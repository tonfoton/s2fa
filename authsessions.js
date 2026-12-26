'use strict';
/**
 * Список ожидающих запросов входа (GetAuthSessionsForAccount).
 * Steam принимает этот метод только как GET (как делает мобильное приложение);
 * steam-session шлёт его POST-ом, отсюда «WebAPI error 405». Поэтому делаем GET сами.
 * client_id — uint64, поэтому разбираем без потери точности (BigInt / регулярка по тексту).
 */

const https = require('https');
const http = require('http');

const BASE = 'https://api.steampowered.com';

function readVarint(buf, pos) {
    let result = 0n, shift = 0n;
    for (;;) {
        if (pos >= buf.length) throw new Error('обрыв protobuf');
        const b = buf[pos++];
        result |= BigInt(b & 0x7f) << shift;
        if (!(b & 0x80)) return [result, pos];
        shift += 7n;
    }
}

/** protobuf: repeated uint64 client_ids = 1 (поддерживает и packed, и обычный вариант) */
function parseClientIdsProto(buf) {
    const ids = [];
    let pos = 0;
    while (pos < buf.length) {
        let key; [key, pos] = readVarint(buf, pos);
        const field = Number(key >> 3n), wire = Number(key & 7n);
        if (wire === 0) { let v; [v, pos] = readVarint(buf, pos); if (field === 1) ids.push(v.toString()); }
        else if (wire === 2) {
            let len; [len, pos] = readVarint(buf, pos);
            const end = pos + Number(len);
            if (field === 1) { let p = pos; while (p < end) { let v; [v, p] = readVarint(buf, p); ids.push(v.toString()); } }
            pos = end;
        } else if (wire === 1) pos += 8;
        else if (wire === 5) pos += 4;
        else throw new Error('неизвестный тип поля protobuf');
    }
    return ids;
}

function parseClientIds(buf, contentType = '') {
    const text = buf.toString('utf8');
    if (/json/i.test(contentType) || /^\s*[{[]/.test(text)) {
        const m = /"client_ids"\s*:\s*\[([^\]]*)\]/.exec(text); // regexp, чтобы uint64 не потерял точность
        return m ? (m[1].match(/\d+/g) || []) : [];
    }
    return parseClientIdsProto(buf);
}

function listClientIds(accessToken, base = BASE) {
    return new Promise((resolve, reject) => {
        const url = `${base}/IAuthenticationService/GetAuthSessionsForAccount/v1/?access_token=${encodeURIComponent(accessToken)}`;
        const lib = url.startsWith('https') ? https : http;
        lib.get(url, { headers: { 'User-Agent': 'okhttp/3.12.12', Accept: '*/*' } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`WebAPI error ${res.statusCode}`));
                try { resolve(parseClientIds(Buffer.concat(chunks), res.headers['content-type'] || '')); } catch (e) { reject(e); }
            });
        }).on('error', reject);
    });
}

module.exports = { listClientIds, parseClientIds };