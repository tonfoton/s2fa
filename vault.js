'use strict';
/**
 * Шифрованное хранилище паролей.
 * Мастер-пароль -> scrypt (N=2^16) -> ключ AES-256-GCM. Мастер-пароль нигде не хранится.
 * Файл: JSON { v, salt, kdf, iv, tag, ct }, права 0600, запись атомарная.
 * Ключ живёт только в памяти и затирается при lock() / по таймеру.
 */
const crypto = require('crypto');
const fs = require('fs');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

const KDF = { N: 1 << 16, r: 8, p: 1 };
const MAXMEM = 256 * 1024 * 1024;
const aad = (salt, k) => Buffer.from(`steam2fa-vault-v1|${salt}|${k.N}|${k.r}|${k.p}`);
const b64 = (b) => b.toString('base64');

class Vault {
    constructor(file, lockMinutes = 30, revealMinutes = 10) {
        this.file = file;
        this.lockMinutes = lockMinutes;
        this.revealMinutes = revealMinutes; // сколько минут после ввода мастер-пароля можно смотреть пароли без повторного ввода
        this.revealUntil = 0;
        this.key = null; this.data = null; this.salt = null; this.kdf = null;
        this.timer = null; this.lockAt = null;
        this.fails = 0; this.blockedUntil = 0;
    }

    exists() { return fs.existsSync(this.file); }
    get unlocked() { return !!this.key; }
    names() { return this.data ? Object.keys(this.data.passwords) : []; }
    status() {
        return { exists: this.exists(), unlocked: this.unlocked, saved: this.names(), lockMinutes: this.lockMinutes, lockAt: this.lockAt,
            revealMinutes: this.revealMinutes, revealUntil: this.canReveal() ? this.revealUntil : null };
    }

    _derive(master, salt, kdf) { return scrypt(String(master), salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: MAXMEM }); }
    _throttle() {
        const left = this.blockedUntil - Date.now();
        if (left > 0) throw new Error(`Слишком много попыток, подождите ${Math.ceil(left / 1000)} с`);
    }
    _fail() { this.fails++; this.blockedUntil = Date.now() + Math.min(2 ** this.fails * 500, 60000); }
    _openReveal() { this.revealUntil = this.revealMinutes > 0 ? Date.now() + this.revealMinutes * 60e3 : 0; }
    canReveal() { return this.unlocked && Date.now() < this.revealUntil; }
    closeReveal() { this.revealUntil = 0; }
    _need() { if (!this.key) throw new Error('Хранилище заблокировано'); }
    _arm() {
        clearTimeout(this.timer);
        this.lockAt = null;
        if (this.lockMinutes > 0) {
            const ms = this.lockMinutes * 60e3;
            this.lockAt = Date.now() + ms;
            this.timer = setTimeout(() => this.lock(), ms);
            this.timer.unref();
        }
    }
    _save() {
        const iv = crypto.randomBytes(12);
        const c = crypto.createCipheriv('aes-256-gcm', this.key, iv);
        c.setAAD(aad(this.salt, this.kdf));
        const ct = Buffer.concat([c.update(JSON.stringify(this.data), 'utf8'), c.final()]);
        const out = { v: 1, salt: this.salt, kdf: this.kdf, iv: b64(iv), tag: b64(c.getAuthTag()), ct: b64(ct) };
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
    }

    async create(master) {
        if (this.exists()) throw new Error('Хранилище уже существует');
        if (String(master || '').length < 10) throw new Error('Мастер-пароль: минимум 10 символов');
        const salt = crypto.randomBytes(16);
        this.kdf = { ...KDF }; this.salt = b64(salt);
        this.key = await this._derive(master, salt, this.kdf);
        this.data = { passwords: {} };
        this._save(); this._arm(); this._openReveal();
    }

    async unlock(master) {
        this._throttle();
        if (!this.exists()) throw new Error('Хранилище не создано');
        const f = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        const key = await this._derive(master, Buffer.from(f.salt, 'base64'), f.kdf);
        try {
            const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(f.iv, 'base64'));
            d.setAAD(aad(f.salt, f.kdf));
            d.setAuthTag(Buffer.from(f.tag, 'base64'));
            const json = Buffer.concat([d.update(Buffer.from(f.ct, 'base64')), d.final()]).toString('utf8');
            this.data = JSON.parse(json);
        } catch {
            key.fill(0); this._fail();
            throw new Error('Неверный мастер-пароль');
        }
        if (this.key) this.key.fill(0);
        this.key = key; this.salt = f.salt; this.kdf = f.kdf; this.fails = 0;
        this._arm(); this._openReveal();
    }

    /** Повторная проверка мастер-пароля для опасных действий (показ пароля). */
    async verify(master) {
        this._need(); this._throttle();
        const key = await this._derive(master, Buffer.from(this.salt, 'base64'), this.kdf);
        const ok = key.length === this.key.length && crypto.timingSafeEqual(key, this.key);
        key.fill(0);
        if (!ok) { this._fail(); throw new Error('Неверный мастер-пароль'); }
        this.fails = 0; this._arm(); this._openReveal();
    }

    async changeMaster(old, next) {
        await this.verify(old);
        if (String(next || '').length < 10) throw new Error('Мастер-пароль: минимум 10 символов');
        const salt = crypto.randomBytes(16);
        const key = await this._derive(next, salt, { ...KDF });
        this.key.fill(0);
        this.key = key; this.salt = b64(salt); this.kdf = { ...KDF };
        this._save(); this._arm();
    }

    get(name) { return this.data ? (this.data.passwords[name] ?? null) : null; }
    async set(name, password) {
        this._need();
        if (!password) throw new Error('Пустой пароль');
        this.data.passwords[name] = password; this._save(); this._arm();
    }
    async remove(name) { this._need(); delete this.data.passwords[name]; this._save(); this._arm(); }

    lock() {
        clearTimeout(this.timer);
        if (this.key) this.key.fill(0);
        this.key = null; this.data = null; this.lockAt = null; this.revealUntil = 0;
    }
}

module.exports = Vault;