'use strict';
/**
 * Привязка нового мобильного аутентификатора (как «Добавить аккаунт» в SDA).
 * Шаги: вход (пароль + код из письма) -> AddAuthenticator -> SMS-код -> FinalizeAddAuthenticator.
 * Секреты пишутся в <maFiles>/<steamid>.maFile.pending СРАЗУ после AddAuthenticator (чтобы не потерять код
 * восстановления), а после успешной активации файл переименовывается в <steamid>.maFile.
 * Незавершённый файл .pending программа аккаунтом не считает (читаются только *.maFile).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SteamTotp = require('steam-totp');

const G = { EmailCode: 2, DeviceCode: 3, DeviceConfirmation: 4, EmailConfirmation: 5 };
const ENABLE_ERR = {
    2: 'Steam не разрешил привязку без телефона для этого аккаунта. Привяжите номер на сайте Steam (Настройки аккаунта → Контактные данные) и повторите.',
    29: 'На аккаунте уже включён мобильный аутентификатор. Сначала снимите его (нужен код восстановления R12345).',
    84: 'Слишком много попыток привязки — подождите и повторите позже.',
};
const TTL = 30 * 60e3;
const p = (fn) => new Promise((res, rej) => fn((e, v) => (e ? rej(e) : res(v))));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Коды из письма — буквы и цифры в верхнем регистре; из SMS — цифры. Убираем пробелы/дефисы при вставке.
const normCode = (c) => String(c || '').replace(/[\s-]/g, '').toUpperCase();

function friendlyLogin(e) {
    const m = String((e && e.message) || e);
    if (/InvalidPassword/i.test(m) || (e && e.eresult === 5)) return 'Неверный логин или пароль';
    if (/RateLimit|Throttle/i.test(m) || (e && [84, 87].includes(e.eresult))) return 'Слишком много попыток входа — подождите и повторите позже';
    return m;
}

class Linker {
    constructor({ dir, saveRefresh, accountExists, onLinked, deps = {} }) {
        this.dir = dir;
        this.saveRefresh = saveRefresh || (() => {});
        this.accountExists = accountExists || (() => false);
        this.onLinked = onLinked || (async () => {});
        const ss = deps.LoginSession ? null : require('steam-session');
        this.LoginSession = deps.LoginSession || ss.LoginSession;
        this.MobileApp = (deps.EAuthTokenPlatformType || ss.EAuthTokenPlatformType).MobileApp;
        this.SteamCommunity = deps.SteamCommunity || require('steamcommunity');
        this.links = new Map();
        const t = setInterval(() => this._gc(), 60e3); t.unref();
    }

    _gc() {
        for (const [id, l] of this.links) if (Date.now() - l.createdAt > TTL) this._drop(id);
    }
    _drop(id) {
        const l = this.links.get(id); if (!l) return;
        try { l.session && l.session.cancelLoginAttempt && l.session.cancelLoginAttempt(); } catch { /* уже завершена */ }
        l.password = null; l.secret = null; this.links.delete(id);
    }
    _get(id) { const l = this.links.get(id); if (!l) throw new Error('Сессия привязки не найдена или устарела — начните заново'); return l; }
    _expect(l, step) { if (l.step !== step) throw new Error(`Сейчас шаг «${l.step}», а не «${step}»`); }
    _set(l, step, message = '') { l.step = step; l.message = message; }
    _fail(l, e) {
        if (l.step === 'done') return;
        this._set(l, 'error', friendlyLogin(e));
        l.password = null; l.secret = null;
        try { l.session.cancelLoginAttempt(); } catch { /* ignore */ }
    }

    status(id) {
        const l = this._get(id);
        return { id: l.id, step: l.step, message: l.message, hint: l.hint || '', via: l.step === 'sms_code' ? (l.via || '') : '', resumed: !!l.resumed, accountName: l.accountName };
    }

    async start(accountName, password, remember) {
        accountName = String(accountName || '').trim(); password = String(password || '');
        if (!accountName || !password) throw new Error('Введите логин и пароль');
        if (this.accountExists(accountName)) throw new Error(`Для аккаунта «${accountName}» уже есть maFile`);
        for (const l of this.links.values()) {
            if (l.accountName.toLowerCase() === accountName.toLowerCase() && !['done', 'error'].includes(l.step)) throw new Error('Привязка этого аккаунта уже идёт');
        }
        const l = { id: crypto.randomBytes(8).toString('hex'), accountName, password, remember: !!remember, step: 'logging_in', message: '', hint: '', createdAt: Date.now() };
        const session = new this.LoginSession(this.MobileApp);
        l.session = session;
        session.on('authenticated', () => { this._afterAuth(l).catch((e) => this._fail(l, e)); });
        session.on('error', (e) => this._fail(l, e));
        session.on('timeout', () => this._fail(l, new Error('Время ожидания подтверждения входа истекло')));
        this.links.set(l.id, l);

        let r;
        try { r = await session.startWithCredentials({ accountName, password }); } catch (e) { this.links.delete(l.id); throw new Error(friendlyLogin(e)); }
        if (r && r.actionRequired) {
            const acts = r.validActions || [];
            const types = acts.map((a) => a.type);
            const email = acts.find((a) => a.type === G.EmailCode);
            if (email) { l.hint = email.detail || ''; l.emailHint = l.hint; this._set(l, 'email_code'); }
            else if (types.includes(G.EmailConfirmation)) this._set(l, 'email_confirm');
            else if (types.includes(G.DeviceCode) || types.includes(G.DeviceConfirmation)) this._fail(l, new Error('На аккаунте уже включён мобильный аутентификатор — привязывать нечего.'));
            else this._fail(l, new Error('Steam запросил неподдерживаемый тип подтверждения входа'));
        }
        return this.status(l.id);
    }

    async submitEmail(id, code) {
        const l = this._get(id); this._expect(l, 'email_code');
        try { await l.session.submitSteamGuardCode(normCode(code)); } catch (e) {
            throw new Error(/InvalidLoginAuthCode|Invalid|mismatch/i.test(e.message) || e.eresult === 65 ? 'Неверный код из письма' : friendlyLogin(e));
        }
        if (l.step === 'email_code') this._set(l, 'logging_in'); // событие 'authenticated' могло уже сработать
        return this.status(id);
    }

    async _afterAuth(l) {
        if (['done', 'error'].includes(l.step) || l.secret) return;
        this._set(l, 'enabling');
        const s = l.session;
        l.steamid = s.steamID.getSteamID64();
        l.token = s.accessToken;
        l.final = path.join(this.dir, `${l.steamid}.maFile`);
        l.pending = l.final + '.pending';
        if (fs.existsSync(l.final) || this.accountExists(l.accountName)) throw new Error('Для этого аккаунта уже есть maFile — привязывать заново нельзя');

        const community = new this.SteamCommunity();
        community.setCookies(await s.getWebCookies());
        community.setMobileAppAccessToken(s.accessToken);
        l.community = community;

        if (this._resume(l)) return;   // есть незавершённая привязка с прошлой попытки — продолжаем её
        await this._enable(l);
    }

    /** Секреты уже записаны прошлой попыткой (.pending): не создаём аутентификатор заново, а просим код. */
    _resume(l) {
        if (!fs.existsSync(l.pending)) return false;
        let old;
        try { old = JSON.parse(fs.readFileSync(l.pending, 'utf8')); } catch { return false; }
        if (!old.shared_secret) return false;
        this._arm(l, old, true);
        return true;
    }

    async _enable(l) {
        let res;
        try { res = await p((cb) => l.community.enableTwoFactor(cb)); } catch (e) { throw new Error(ENABLE_ERR[e.eresult] || e.message); }
        const maFile = {
            shared_secret: res.shared_secret, serial_number: res.serial_number, revocation_code: res.revocation_code,
            uri: res.uri, server_time: res.server_time, account_name: res.account_name || l.accountName,
            token_gid: res.token_gid, identity_secret: res.identity_secret, secret_1: res.secret_1, status: res.status,
            device_id: SteamTotp.getDeviceID(l.steamid), phone_number_hint: res.phone_number_hint, confirm_type: res.confirm_type,
            fully_enrolled: false,
        };
        fs.writeFileSync(l.pending, JSON.stringify(maFile, null, 2), { mode: 0o600, flag: 'wx' });
        this._arm(l, maFile, false);
    }

    /** Куда Steam отправил код: на телефон (SMS) или, если телефона нет, на почту. */
    _arm(l, data, resumed) {
        const via = (data.confirm_type === 3 || !data.phone_number_hint) ? 'email' : 'sms';
        Object.assign(l, { secret: data.shared_secret, revocation: data.revocation_code, via, resumed, bad: 0,
            hint: via === 'sms' ? String(data.phone_number_hint) : (l.emailHint || '') });
        this._set(l, 'sms_code');
    }

    /** «Выслать код заново»: старый .pending откладываем в сторону и создаём аутентификатор заново. */
    async restart(id) {
        const l = this._get(id); this._expect(l, 'sms_code');
        if (l.busy) throw new Error('Дождитесь окончания проверки кода');
        const old = `${l.pending}.${Date.now()}.old`;
        fs.renameSync(l.pending, old);
        const prev = { secret: l.secret, revocation: l.revocation, via: l.via, hint: l.hint, resumed: l.resumed };
        try { await this._enable(l); } catch (e) {
            fs.renameSync(old, l.pending); Object.assign(l, prev); this._set(l, 'sms_code'); // возвращаем как было
            throw e;
        }
        return this.status(id);
    }

    /** Завершение привязки так же, как приложение Steam: activation_code + validate_sms_code + TOTP-код. */
    async _finalizeCall(l, activation) {
        let diff = await new Promise((res) => {
            let done = false;
            const t = setTimeout(() => { if (!done) { done = true; res(0); } }, 3000);
            SteamTotp.getTimeOffset((err, off) => { if (done) return; done = true; clearTimeout(t); res(err ? 0 : off); });
        });
        for (let attempt = 0; attempt < 30; attempt++) {
            const body = await new Promise((res, rej) => l.community.httpRequestPost({
                uri: `https://api.steampowered.com/ITwoFactorService/FinalizeAddAuthenticator/v1/?access_token=${l.token}`,
                form: {
                    steamid: l.steamid, authenticator_code: SteamTotp.generateAuthCode(l.secret, diff),
                    authenticator_time: Math.floor(Date.now() / 1000), activation_code: activation, validate_sms_code: 1,
                },
                json: true,
            }, (err, r, b) => (err ? rej(err) : res(b)), 'steamcommunity'));
            const r = body && body.response;
            if (!r) throw new Error('Steam вернул пустой ответ');
            if (r.server_time) diff = Number(r.server_time) - Math.floor(Date.now() / 1000);
            if (Number(r.status) === 89) { const e = new Error('Invalid activation code'); e.status = 89; throw e; }
            if (r.want_more) { diff += 30; await sleep(500); continue; }
            if (!r.success) { const e = new Error(`Steam отклонил привязку (status ${r.status})`); e.status = r.status; throw e; }
            return;
        }
        throw new Error('Не удалось подобрать код аутентификатора за 30 попыток');
    }

    async finalize(id, code) {
        const l = this._get(id); this._expect(l, 'sms_code');
        if (l.busy) throw new Error('Проверка кода уже идёт');
        const activation = normCode(code);
        if (!activation) throw new Error('Введите код');
        l.busy = true;
        try { await this._finalizeCall(l, activation); } catch (e) {
            l.busy = false;
            console.log(`[link] ${l.accountName}: Steam не завершил привязку (status ${e.status || '—'})`);
            if (/Invalid activation code/i.test(e.message)) {
                l.bad = (l.bad || 0) + 1;
                throw new Error(`Неверный код ${l.via === 'email' ? 'из письма' : 'из SMS'}` +
                    (l.bad >= 2 ? '. Если код не подходит или не приходит, нажмите «Создать заново» — Steam пришлёт новый.' : ''));
            }
            throw e;
        }
        const data = JSON.parse(fs.readFileSync(l.pending, 'utf8'));
        data.fully_enrolled = true;
        fs.writeFileSync(l.pending, JSON.stringify(data, null, 2), { mode: 0o600 });
        fs.renameSync(l.pending, l.final);
        try { this.saveRefresh(data.account_name, l.session.refreshToken); } catch { /* вход можно будет выполнить позже */ }
        try { await this.onLinked({ accountName: data.account_name, password: l.password, remember: l.remember }); } catch { /* необязательно */ }
        const out = { id: l.id, step: 'done', accountName: data.account_name, revocationCode: l.revocation, file: l.final };
        l.password = null; l.secret = null; l.busy = false;
        this._set(l, 'done');
        return out;
    }

    cancel(id) {
        const l = this.links.get(id);
        const pending = l && l.pending && fs.existsSync(l.pending) ? l.pending : null;
        this._drop(id);
        return { ok: true, pendingFile: pending };
    }
}

module.exports = Linker;