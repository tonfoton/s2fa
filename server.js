#!/usr/bin/env node
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const SteamTotp = require('steam-totp');
const SteamCommunity = require('steamcommunity');
const SteamID = require('steamid');
const { LoginSession, LoginApprover, EAuthTokenPlatformType, EAuthSessionGuardType } = require('steam-session');
const Vault = require('./vault');
const { listClientIds } = require('./authsessions');
const { parseMarketPage, parseWallet, summarizeInventory, inspectMarketPage, parseEligibilityCookie, decodeEligibility, decodeTradeEligibility } = require('./marketpage');
const Linker = require('./linker');

let sea = null;
try { sea = require('node:sea'); } catch {}
const IS_SEA = !!(sea && sea.isSea());
const BASE_DIR = IS_SEA ? path.dirname(process.execPath) : __dirname;

const CONFIG_DIR = path.resolve(process.env.STEAM2FA_DIR || path.join(BASE_DIR, 'data'));
const MA_DIR = path.resolve(process.env.STEAM2FA_MAFILES || path.join(BASE_DIR, 'maFiles'));
const SES_DIR = path.join(CONFIG_DIR, 'sessions');
const LOCK_FILE = path.join(CONFIG_DIR, '.lock');

const EXPLICIT_PORT = !!process.env.PORT;
let activePort = parseInt(process.env.PORT || '8787', 10) || 8787;
const TOKEN = crypto.randomBytes(24).toString('hex');

fs.mkdirSync(MA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(SES_DIR, { recursive: true, mode: 0o700 });

const vault = new Vault(
    path.join(CONFIG_DIR, 'vault.json'),
    parseFloat(process.env.STEAM2FA_LOCK_MIN || '30'),
    parseFloat(process.env.STEAM2FA_REVEAL_MIN || '10')
);
const passwordFor = (acc) => vault.get(acc.name) || acc.password || null;

const CONF_TYPES = { 1: 'Подтверждение', 2: 'Обмен', 3: 'Продажа на маркете', 5: 'Смена телефона', 6: 'Восстановление аккаунта', 9: 'Подтверждение' };

function safeEq(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function parseEnv(file) {
    const out = {};
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
        if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
    return out;
}

const warned = new Set();
function warnOnce(key, msg) { if (!warned.has(key + msg)) { warned.add(key + msg); console.log(`[maFile] ${key}: ${msg}`); } }

function loadAccounts() {
    const acc = Object.create(null);
    const envFiles = new Set([
        path.join(process.cwd(), '.env'),
        path.join(BASE_DIR, '.env'),
        path.join(CONFIG_DIR, '.env'),
    ]);
    for (const f of envFiles) {
        if (!fs.existsSync(f)) continue;
        const e = parseEnv(f);
        if (e.STEAM_SHARED_SECRET && e.STEAM_ACCOUNT_NAME) {
            acc[e.STEAM_ACCOUNT_NAME] = {
                name: e.STEAM_ACCOUNT_NAME,
                shared: e.STEAM_SHARED_SECRET,
                identity: e.STEAM_IDENTITY_SECRET || null,
                password: e.STEAM_PASSWORD || null,
            };
        }
    }
    for (const dir of new Set([process.cwd(), BASE_DIR])) {
        if (path.resolve(dir) === MA_DIR) continue;
        try {
            for (const f of fs.readdirSync(dir).filter((x) => /\.mafile$/i.test(x))) {
                warnOnce(path.join(dir, f), `не загружен — перенесите файл в ${MA_DIR}`);
            }
        } catch {}
    }
    let files = [];
    try { files = fs.readdirSync(MA_DIR).filter((x) => /\.mafile$/i.test(x)); } catch (e) { warnOnce(MA_DIR, `папка недоступна: ${e.message}`); }
    for (const f of files) {
        const full = path.join(MA_DIR, f);
        try {
            const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
            const d = {};
            for (const [k, v] of Object.entries(raw)) d[k.toLowerCase()] = v;
            const shared = d.shared_secret || d.sharedsecret;
            const identity = d.identity_secret || d.identitysecret || null;
            const name = d.account_name || d.accountname || (d.session && d.session.accountname) || f.replace(/\.mafile$/i, '');
            if (!shared) { warnOnce(full, `нет shared_secret (ключи: ${Object.keys(raw).join(', ')})`); continue; }
            const prev = acc[name] || {};
            acc[name] = { name, shared, identity: identity || prev.identity || null, password: prev.password || null };
            warnOnce(full, `загружен аккаунт «${name}»${identity ? '' : ' (без identity_secret — подтверждения недоступны)'}`);
        } catch (e) {
            warnOnce(full, e instanceof SyntaxError ? 'не JSON — возможно, файл зашифрован паролем SDA (дешифровка не поддерживается)' : e.message);
        }
    }
    return acc;
}

let offsetCache = { v: 0, at: 0 };
function timeOffset() {
    if (Date.now() - offsetCache.at < 3600e3 && offsetCache.at) return Promise.resolve(offsetCache.v);
    return new Promise((resolve) => {
        SteamTotp.getTimeOffset((err, off) => {
            if (!err) offsetCache = { v: off, at: Date.now() };
            resolve(err ? offsetCache.v : off);
        });
    });
}

const sessFile = (n) => path.join(SES_DIR, encodeURIComponent(n) + '.json');
const readRefresh = (n) => { try { return JSON.parse(fs.readFileSync(sessFile(n), 'utf8')).refreshToken; } catch { return null; } };
function saveRefresh(n, refreshToken) {
    fs.writeFileSync(sessFile(n), JSON.stringify({ refreshToken }), { mode: 0o600 });
}

const runtime = new Map();
const isAuthError = (e) => /not logged in|401|403|access denied|expired|invalid.*token|AccessDenied|NotLoggedOn/i.test(String(e && (e.message || e)));

class NeedLogin extends Error { constructor() { super('Нужен вход: введите пароль'); this.code = 'LOGIN_REQUIRED'; } }

async function buildRuntime(acc) {
    const refreshToken = readRefresh(acc.name);
    if (!refreshToken) throw new NeedLogin();
    const session = new LoginSession(EAuthTokenPlatformType.MobileApp);
    session.refreshToken = refreshToken;
    try {
        await session.refreshAccessToken();
        const cookies = await session.getWebCookies();
        const community = new SteamCommunity();
        community.setCookies(cookies);
        const approver = new LoginApprover(session.accessToken, acc.shared);
        const rt = { community, approver, accessToken: session.accessToken, steamid: session.steamID.getSteamID64(), at: Date.now() };
        runtime.set(acc.name, rt);
        return rt;
    } catch (e) {
        if (isAuthError(e) || /refresh token/i.test(e.message)) { try { fs.unlinkSync(sessFile(acc.name)); } catch {} throw new NeedLogin(); }
        throw e;
    }
}

const autoState = new Map();
const AUTO_COOLDOWN = 5 * 60e3;

async function tryAutoLogin(acc) {
    const pw = passwordFor(acc);
    if (!pw) return false;
    const st = autoState.get(acc.name) || {};
    if (st.promise) return st.promise;
    if (st.failedAt && Date.now() - st.failedAt < AUTO_COOLDOWN) {
        const left = Math.ceil((AUTO_COOLDOWN - (Date.now() - st.failedAt)) / 1000);
        throw new Error(`Автовход не удался: ${st.error} (повтор через ${left} с)`);
    }
    console.log(`[auth] сессия «${acc.name}» недействительна — автовход…`);
    const promise = login(acc, pw).then(() => true).catch((e) => {
        autoState.set(acc.name, { failedAt: Date.now(), error: e.message });
        throw new Error(`Автовход не удался: ${e.message}`);
    });
    autoState.set(acc.name, { promise });
    return promise;
}

async function getRuntime(acc, force) {
    const cur = runtime.get(acc.name);
    if (!force && cur && Date.now() - cur.at < 6 * 3600e3) return cur;
    try { return await buildRuntime(acc); } catch (e) {
        if (!(e instanceof NeedLogin)) throw e;
        let ok = false;
        try { ok = await tryAutoLogin(acc); } catch (ae) { const n = new NeedLogin(); n.message = ae.message; throw n; }
        if (!ok) throw e;
        return buildRuntime(acc);
    }
}

async function withAuth(acc, fn) {
    let rt = await getRuntime(acc);
    try { return await fn(rt); } catch (e) {
        if (e instanceof NeedLogin || !isAuthError(e)) throw e;
        rt = await getRuntime(acc, true);
        return fn(rt);
    }
}

async function login(acc, password) {
    password = password || passwordFor(acc);
    if (!password) throw new NeedLogin();
    const off = await timeOffset();
    const session = new LoginSession(EAuthTokenPlatformType.MobileApp);
    const done = new Promise((resolve, reject) => {
        session.once('authenticated', resolve);
        session.once('error', reject);
        session.once('timeout', () => reject(new Error('Таймаут входа')));
    });
    done.catch(() => {});
    const start = await session.startWithCredentials({ accountName: acc.name, password });
    if (start.actionRequired) {
        const guard = (start.validActions || []).find((a) => a.type === EAuthSessionGuardType.DeviceCode);
        if (!guard) throw new Error('Steam просит неподдерживаемый тип подтверждения (не код из аутентификатора)');
        await session.submitSteamGuardCode(SteamTotp.generateAuthCode(acc.shared, off));
    }
    await done;
    saveRefresh(acc.name, session.refreshToken);
    runtime.delete(acc.name);
    autoState.delete(acc.name);
}

const p = (fn) => new Promise((res, rej) => fn((err, v) => (err ? rej(err) : res(v))));

async function listConfirmations(acc) {
    if (!acc.identity) throw new Error('Для аккаунта не задан identity_secret');
    return withAuth(acc, async (rt) => {
        const time = SteamTotp.time(await timeOffset());
        const key = SteamTotp.getConfirmationKey(acc.identity, time, 'list');
        const confs = await p((cb) => rt.community.getConfirmations(time, { tag: 'list', key }, cb));
        return confs.map((c) => ({
            id: String(c.id), nonce: c.key, creator: String(c.creator), type: c.type,
            typeName: CONF_TYPES[c.type] || `Тип ${c.type}`, title: c.title,
            sending: c.sending, receiving: c.receiving, icon: c.icon,
            time: c.timestamp ? new Date(c.timestamp).toISOString() : null,
        }));
    });
}

async function respondConfirmations(acc, ids, accept) {
    const all = await listConfirmations(acc);
    const picked = all.filter((c) => ids.includes(c.id));
    if (!picked.length) throw new Error('Подтверждения не найдены (возможно, уже обработаны)');
    return respondPicked(acc, picked, accept);
}

async function respondPicked(acc, picked, accept) {
    return withAuth(acc, async (rt) => {
        const time = SteamTotp.time(await timeOffset());
        const key = SteamTotp.getConfirmationKey(acc.identity, time, accept ? 'allow' : 'cancel');
        await p((cb) => rt.community.respondToConfirmation(
            picked.map((c) => c.id), picked.map((c) => c.nonce), time, key, accept, cb));
        return { handled: picked.length };
    });
}

async function listLogins(acc) {
    return withAuth(acc, async (rt) => {
        const h = rt.approver._handler;
        const ids = await listClientIds(rt.accessToken);
        const out = [];
        for (const clientId of ids) {
            const i = await h.getAuthSessionInfo(rt.accessToken, { clientId });
            out.push({
                clientId: String(clientId), version: i.version, ip: i.ip,
                place: [i.city, i.state, i.geoloc].filter(Boolean).join(', '),
                device: i.deviceFriendlyName, platform: i.platformType,
                mismatch: !!i.locationMismatch, highUsage: !!i.highUsageLogin, history: i.loginHistory,
            });
        }
        return out;
    });
}

async function respondLogin(acc, clientId, approve) {
    const logins = await listLogins(acc);
    const l = logins.find((x) => x.clientId === String(clientId));
    if (!l) throw new Error('Запрос входа уже не активен');
    return withAuth(acc, async (rt) => {
        await rt.approver.approveAuthSession({ qrChallengeUrl: `https://s.team/q/${l.version}/${l.clientId}`, approve: !!approve });
        return { ok: true };
    });
}

const INV_APPS = { 730: { ctx: 2, name: 'CS2' }, 570: { ctx: 2, name: 'Dota 2' }, 440: { ctx: 2, name: 'TF2' }, 753: { ctx: 6, name: 'предметы Steam' } };

async function accountStatus(acc, appid = 730) {
    const app = INV_APPS[appid] ? appid : 730;
    let tries = 0;
    return withAuth(acc, async (rt) => {
        tries++;
        const get = (opts) => new Promise((res) => rt.community.httpRequestGet(opts,
            (err, r, body) => res({ err, status: r ? r.statusCode : ((err && err.code) || null), headers: r ? r.headers : {}, body })));

        const ec = await get({ uri: 'https://steamcommunity.com/market/eligibilitycheck/?goto=%2Fmarket%2F', followRedirect: false });
        const loc = String((ec.headers && ec.headers.location) || '');
        const jarStr = rt.community._jar && typeof rt.community._jar.getCookieString === 'function'
            ? rt.community._jar.getCookieString('https://steamcommunity.com/market/') : '';
        const elig = parseEligibilityCookie(ec.headers && ec.headers['set-cookie'], jarStr);
        const invalidCookie = !!(elig && !elig.allowed && (elig.reason & (1 << 10)));

        let session = 'unknown';
        if ([401, 403].includes(Number(ec.status)) || /\/login\b/i.test(loc) || invalidCookie) session = 'guest';
        else if (Number(ec.status) === 429) session = 'rate_limited';
        else if (elig) session = 'ok';
        if (session === 'guest' && tries === 1) throw Object.assign(new Error('Not logged in: сессия торговой площадки не принята'), { guest: true });

        let page = { state: 'unknown', reasons: [] }, pageError = null, wallet = null, pg = null;
        if (elig && session === 'ok') {
            page = decodeEligibility(elig);
        } else if (session === 'guest') {
            pageError = 'сессия не принята (Steam отдал страницу как гостю) — нажмите «Выйти» и войдите в аккаунт заново';
        } else if (session === 'rate_limited') {
            pageError = 'Steam временно ограничил частоту запросов (429) — повторите через несколько минут';
        } else {
            const mp = await get({ uri: 'https://steamcommunity.com/market/' });
            if (mp.err && !mp.body) pageError = mp.err.message;
            else {
                const html = String(mp.body || '');
                pg = inspectMarketPage(html);
                if (pg.loggedIn) { page = parseMarketPage(html); wallet = parseWallet(html); }
                else pageError = 'не удалось подтвердить, что сессия действует';
            }
        }

        if (!wallet && session !== 'guest' && session !== 'rate_limited') {
            const ip = await get({ uri: `https://steamcommunity.com/profiles/${rt.steamid}/inventory/` });
            if (ip.body) wallet = parseWallet(String(ip.body));
        }

        const diag = {
            ...(pg || {}),
            session,
            sessionStatus: ec.status,
            eligibility: elig ? { allowed: elig.allowed, reason: elig.reason, allowedAt: elig.allowedAt } : null,
            hasWallet: !!wallet,
        };

        let u = null, profileError = null;
        try {
            const sid = rt.community.steamID || new SteamID(rt.steamid);
            u = await p((cb) => rt.community.getSteamUser(sid, cb));
        } catch (e) { profileError = e.message; }

        let inv = null, invError = null;
        try {
            const body = await new Promise((res, rej) => rt.community.httpRequestGet(
                { uri: `https://steamcommunity.com/inventory/${rt.steamid}/${app}/${INV_APPS[app].ctx}?l=english&count=1000`, json: true },
                (err, r, b) => (err ? rej(err) : res(b))));
            inv = { appid: app, name: INV_APPS[app].name, ...summarizeInventory(body) };
        } catch (e) { invError = e.message; }

        const tradeBan = u ? String(u.tradeBanState || 'None') : null;
        const banned = (!!tradeBan && /^banned$/i.test(tradeBan)) || !!(elig && !elig.allowed && (elig.reason & (1 << 4)));
        const probation = !!tradeBan && /probation/i.test(tradeBan);
        const limited = u ? !!u.isLimitedAccount : (elig && !elig.allowed && (elig.reason & (1 << 3)) ? true : null);

        let market;
        if (page.state === 'blocked') {
            market = { state: 'blocked', reason: page.reasons.join(' • '), reasons: page.reasons };
        } else if (page.state === 'ok') {
            market = { state: 'ok', reason: 'подтверждено Steam, ограничений нет', reasons: [] };
        } else if (page.state === 'clear') {
            market = wallet
                ? { state: 'ok', reason: 'вход подтверждён, ограничений на странице торговой площадки нет', reasons: [] }
                : { state: 'clear', reason: 'на странице ограничений не видно, но подтвердить статус не удалось', reasons: [] };
        } else if (u && (limited || banned)) {
            const r = limited ? 'лимитированный аккаунт (нужны покупки/пополнение на $5+)' : 'торговый бан Valve';
            market = { state: 'blocked', reason: r, reasons: [r] };
        } else {
            market = { state: 'unknown', reason: pageError || 'не удалось проверить доступность торговой площадки', reasons: [] };
        }

        const tradeElig = (elig && session === 'ok') ? decodeTradeEligibility(elig) : { state: 'unknown', reasons: [] };
        const invNote = inv && inv.total > 0
            ? (inv.tradable > 0
                ? ` (доступно к обмену ${inv.tradable} из ${inv.total} в ${inv.name})`
                : ` (предметы в ${inv.name} сейчас под холдом или необменяемые${inv.until ? `; ближайший откроется ${inv.until.slice(0, 10)}` : ''})`)
            : '';

        let trades;
        if (banned) {
            trades = { state: 'blocked', reason: 'торговый бан Valve' };
        } else if (probation) {
            trades = { state: 'warn', reason: 'торговый бан: испытательный срок' };
        } else if (tradeElig.state === 'blocked') {
            trades = { state: 'blocked', reason: tradeElig.reasons.join(' • '), reasons: tradeElig.reasons };
        } else if (tradeElig.state === 'warn') {
            trades = { state: 'warn', reason: tradeElig.reasons.join(' • '), reasons: tradeElig.reasons };
        } else if (market.state === 'ok') {
            trades = { state: 'ok', reason: `торговая площадка открыта, ограничений на обмены не найдено${invNote}` };
        } else if (tradeElig.state === 'market_only') {
            trades = { state: 'clear', reason: `текущее ограничение касается только торговой площадки; блокировок обмена не найдено${invNote}` };
        } else if (tradeElig.reasons.length) {
            trades = { state: 'unknown', reason: tradeElig.reasons.join(' • '), reasons: tradeElig.reasons };
        } else {
            trades = { state: 'unknown', reason: pageError || 'не удалось получить статус ограничений Steam' };
        }

        return {
            name: u ? u.name : null, steamid: rt.steamid, privacy: u ? u.privacyState : null, limited, tradeBan,
            vac: u ? !!u.vacBanned : null, trades, market, inventory: inv, inventoryError: invError, wallet, profileError, diag,
            checkedAt: new Date().toISOString(),
        };
    });
}

const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');
const AUTO_TYPES = { trades: 2, market: 3 };
const clampPoll = (v) => Math.min(300, Math.max(10, Math.round(Number(v)) || 15));
const flags = (o) => ({ trades: !!(o && o.trades), market: !!(o && o.market) });

function loadSettings() {
    const d = { pollSeconds: 15, scope: 'each', global: flags(), accounts: {} };
    try {
        const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
        d.pollSeconds = clampPoll(j.pollSeconds);
        d.scope = j.scope === 'all' ? 'all' : 'each';
        d.global = flags(j.global);
        for (const [n, v] of Object.entries(j.accounts || {})) d.accounts[n] = flags(v);
    } catch {}
    return d;
}
let autoSettings = loadSettings();
function saveSettings() {
    const tmp = SETTINGS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(autoSettings, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, SETTINGS_FILE);
}
function updateSettings(patch) {
    if (patch.pollSeconds != null) autoSettings.pollSeconds = clampPoll(patch.pollSeconds);
    if (patch.scope === 'all' || patch.scope === 'each') autoSettings.scope = patch.scope;
    if (patch.global) autoSettings.global = flags(patch.global);
    if (patch.account && patch.account.name) autoSettings.accounts[patch.account.name] = flags(patch.account);
    saveSettings();
}
const effectiveRule = (name) => (autoSettings.scope === 'all' ? autoSettings.global : (autoSettings.accounts[name] || flags()));
const autoPayload = () => ({ settings: autoSettings, log: autoLog, status: Object.fromEntries(autoStatus) });

const autoLog = [];
const autoStatus = new Map();
const handled = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function logAuto(account, result, title) {
    autoLog.unshift({ at: new Date().toISOString(), account, result, title: title || '' });
    autoLog.length = Math.min(autoLog.length, 50);
    console.log(`[auto] ${account}: ${result}${title ? ' — ' + title : ''}`);
}

async function autoCycle() {
    for (const acc of Object.values(loadAccounts())) {
        const rule = effectiveRule(acc.name);
        if ((!rule.trades && !rule.market) || !acc.identity) continue;
        const st = autoStatus.get(acc.name) || {};
        if (st.nextAt && Date.now() < st.nextAt) continue;
        if (!readRefresh(acc.name) && !passwordFor(acc)) {
            autoStatus.set(acc.name, { ...st, checkedAt: Date.now(), error: 'нет сессии и сохранённого пароля — войдите в аккаунт' });
            continue;
        }
        try {
            const list = await listConfirmations(acc);
            const picked = list.filter((c) =>
                ((rule.trades && c.type === AUTO_TYPES.trades) || (rule.market && c.type === AUTO_TYPES.market)) &&
                !(handled.get(c.id) > Date.now() - 120e3));
            if (picked.length) {
                await respondPicked(acc, picked, true);
                for (const c of picked) { handled.set(c.id, Date.now()); logAuto(acc.name, `подтверждено (${c.typeName})`, c.title); }
            }
            autoStatus.set(acc.name, { checkedAt: Date.now(), error: null, fails: 0 });
        } catch (e) {
            const fails = (st.fails || 0) + 1;
            const wait = Math.min(300e3, autoSettings.pollSeconds * 1000 * 2 ** Math.min(fails, 5));
            autoStatus.set(acc.name, { checkedAt: Date.now(), error: e.message, fails, nextAt: Date.now() + wait });
            if (e.message !== st.error) logAuto(acc.name, 'ошибка', e.message);
        }
        await sleep(1000);
    }
    for (const [id, t] of handled) if (Date.now() - t > 600e3) handled.delete(id);
}

async function autoLoop() {
    for (;;) {
        try { await autoCycle(); } catch (e) { console.error('[auto] сбой цикла:', e); }
        await sleep(autoSettings.pollSeconds * 1000);
    }
}

const linker = new Linker({
    dir: MA_DIR,
    saveRefresh,
    accountExists: (name) => !!loadAccounts()[name],
    onLinked: async ({ accountName, password, remember }) => { if (remember && password && vault.unlocked) await vault.set(accountName, password); },
});

function readPublic(filename) {
    if (IS_SEA) return sea.getAsset(`public/${filename}`, 'utf8');
    return fs.readFileSync(path.join(__dirname, 'public', filename), 'utf8');
}

const send = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
};

const readBody = (req) => new Promise((res, rej) => {
    let b = '', done = false;
    const fail = (e) => { if (!done) { done = true; rej(e); } };
    req.on('data', (c) => {
        b += c;
        if (b.length > 1e5) { req.destroy(); fail(new Error('payload too large')); }
    });
    req.on('error', fail);
    req.on('end', () => {
        if (done) return;
        done = true;
        try {
            const parsed = b ? JSON.parse(b) : {};
            res(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
        } catch (e) { rej(e); }
    });
});

const server = http.createServer(async (req, res) => {
    try {
        const host = (req.headers.host || '').toLowerCase();
        if (host !== `127.0.0.1:${activePort}` && host !== `localhost:${activePort}`) return send(res, 403, { error: 'bad host' });
        const url = new URL(req.url, `http://${host}`);

        if (url.pathname === '/' && req.method === 'GET') {
            if (!safeEq(url.searchParams.get('t') || '', TOKEN)) return send(res, 403, { error: 'Откройте ссылку из терминала (нужен ?t=…)' });
            const html = readPublic('index.html').replace('__TOKEN__', TOKEN);
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
            return res.end(html);
        }
        if (['/vault-ui.js', '/auto-ui.js', '/status-ui.js', '/link-ui.js'].includes(url.pathname) && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end(readPublic(path.basename(url.pathname)));
        }
        if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
        if (!safeEq(String(req.headers['x-token'] || ''), TOKEN)) return send(res, 403, { error: 'bad token' });

        const accounts = loadAccounts();
        const body = req.method === 'POST' ? await readBody(req) : {};
        const name = url.searchParams.get('name') || body.name;
        const acc = name && Object.prototype.hasOwnProperty.call(accounts, name) ? accounts[name] : null;
        const need = () => { if (!acc) throw new Error('Неизвестный аккаунт'); return acc; };

        switch (`${req.method} ${url.pathname}`) {
            case 'GET /api/accounts':
                return send(res, 200, Object.values(accounts).map((a) => ({
                    name: a.name, canConfirm: !!a.identity, loggedIn: !!readRefresh(a.name) || !!passwordFor(a), hasPassword: !!passwordFor(a),
                })));
            case 'GET /api/codes': {
                const off = await timeOffset();
                const now = SteamTotp.time(off);
                const codes = {};
                for (const a of Object.values(accounts)) codes[a.name] = SteamTotp.generateAuthCode(a.shared, off);
                return send(res, 200, { remaining: 30 - (now % 30), codes });
            }
            case 'POST /api/login':
                await login(need(), body.password);
                if (body.remember && body.password && vault.unlocked) await vault.set(acc.name, String(body.password));
                return send(res, 200, { ok: true });
            case 'POST /api/link/start': return send(res, 200, await linker.start(body.accountName, body.password, body.remember));
            case 'POST /api/link/email': return send(res, 200, await linker.submitEmail(body.id, body.code));
            case 'POST /api/link/finalize': return send(res, 200, await linker.finalize(body.id, body.code));
            case 'POST /api/link/restart': return send(res, 200, await linker.restart(body.id));
            case 'GET /api/link/status': return send(res, 200, linker.status(url.searchParams.get('id')));
            case 'POST /api/link/cancel': return send(res, 200, linker.cancel(body.id));
            case 'GET /api/status': return send(res, 200, await accountStatus(need(), Number(url.searchParams.get('app')) || 730));
            case 'GET /api/autoconfirm': return send(res, 200, autoPayload());
            case 'POST /api/autoconfirm':
                if (body.account && !Object.prototype.hasOwnProperty.call(accounts, body.account.name)) throw new Error('Неизвестный аккаунт');
                updateSettings(body);
                return send(res, 200, autoPayload());
            case 'GET /api/vault': return send(res, 200, vault.status());
            case 'POST /api/vault/create': await vault.create(body.master); return send(res, 200, vault.status());
            case 'POST /api/vault/unlock': await vault.unlock(body.master); return send(res, 200, vault.status());
            case 'POST /api/vault/lock': vault.lock(); return send(res, 200, vault.status());
            case 'POST /api/vault/set': await vault.set(need().name, String(body.password || '')); autoState.delete(acc.name); return send(res, 200, vault.status());
            case 'POST /api/vault/remove': await vault.remove(need().name); return send(res, 200, vault.status());
            case 'POST /api/vault/reveal': {
                if (body.master) await vault.verify(body.master);
                else if (!vault.canReveal()) { const e = new Error('Нужен мастер-пароль'); e.code = 'REVEAL_REQUIRED'; throw e; }
                return send(res, 200, { password: vault.get(need().name) });
            }
            case 'POST /api/vault/reveal-close': vault.closeReveal(); return send(res, 200, vault.status());
            case 'POST /api/vault/change-master': await vault.changeMaster(body.master, body.next); return send(res, 200, vault.status());
            case 'POST /api/logout': try { fs.unlinkSync(sessFile(need().name)); } catch {} runtime.delete(name); return send(res, 200, { ok: true });
            case 'GET /api/confirmations': return send(res, 200, await listConfirmations(need()));
            case 'POST /api/confirmations/respond':
                return send(res, 200, await respondConfirmations(need(), (body.ids || []).map(String), !!body.accept));
            case 'GET /api/logins': return send(res, 200, await listLogins(need()));
            case 'POST /api/logins/respond': return send(res, 200, await respondLogin(need(), body.clientId, !!body.approve));
            default: return send(res, 404, { error: 'not found' });
        }
    } catch (e) {
        send(res, e.code === 'LOGIN_REQUIRED' ? 401 : 500, { error: e.message, code: e.code });
    }
});

function openBrowser(link) {
    if (process.platform === 'win32') {
        execFile('cmd', ['/c', 'start', '', link], { windowsHide: true }, () => {});
    } else if (process.platform === 'darwin') {
        execFile('open', [link], () => {});
    } else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
        execFile('xdg-open', [link], () => {});
    }
}

function exitWithPause(code) {
    if (IS_SEA && process.platform === 'win32' && process.stdin.isTTY) {
        console.log('Нажмите Enter, чтобы закрыть окно...');
        process.stdin.resume();
        process.stdin.once('data', () => process.exit(code));
    } else {
        process.exit(code);
    }
}

function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

function acquireLock() {
    for (let i = 0; i < 2; i++) {
        try {
            fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx', mode: 0o600 });
            const release = () => {
                try {
                    if (fs.readFileSync(LOCK_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(LOCK_FILE);
                } catch {}
            };
            process.on('exit', release);
            process.on('SIGINT', () => process.exit(0));
            process.on('SIGTERM', () => process.exit(0));
            process.on('SIGHUP', () => process.exit(0));
            return true;
        } catch (e) {
            if (e.code !== 'EEXIST') throw e;
            let oldPid = NaN;
            try { oldPid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8'), 10); } catch {}
            if (isPidAlive(oldPid)) return false;
            try { fs.unlinkSync(LOCK_FILE); } catch {}
        }
    }
    return false;
}

if (!acquireLock()) {
    console.error(`steam2fa из этой папки уже запущен (${CONFIG_DIR}). Закройте старое окно программы.`);
    exitWithPause(1);
} else {
    let portTries = 0;
    const MAX_PORT_TRIES = 20;

    server.on('error', (e) => {
        if (e.code === 'EADDRINUSE') {
            if (!EXPLICIT_PORT && portTries < MAX_PORT_TRIES) {
                portTries++;
                activePort++;
                return server.listen(activePort, '127.0.0.1');
            }
            console.error(`Порт ${activePort} занят. Закройте программу на этом порту или задайте другой PORT.`);
            return exitWithPause(1);
        }
        throw e;
    });

    server.once('listening', () => {
        activePort = server.address().port;
        const link = `http://127.0.0.1:${activePort}/?t=${TOKEN}`;
        console.log(`steam2fa запущен: ${link}\nДанные: ${CONFIG_DIR}\nmaFiles: ${MA_DIR}`);
        if (!process.argv.includes('--no-open')) openBrowser(link);
        autoLoop();
    });

    server.listen(activePort, '127.0.0.1');
}