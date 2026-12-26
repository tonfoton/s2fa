'use strict';
const fs = require('fs');
const ResEdit = require('resedit');

const [exePath, icoPath] = process.argv.slice(2);
if (!exePath || !icoPath) {
    console.error('Usage: node scripts/set-icon.js <exe> <ico>');
    process.exit(1);
}

const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);
const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const groupId = groups.length ? groups[0].id : 1;
const lang = groups.length ? groups[0].lang : 1033;

ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    groupId,
    lang,
    iconFile.icons.map((i) => i.data)
);

res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));