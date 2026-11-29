// The agent sends every file as .txt. This detects the real format and saves a copy with the right extension.
const fs = require('fs');
const path = require('path');

function realExtension(name, text) {
    const inner = name.replace(/\.txt$/i, '');
    const m = inner.match(/\.([a-z0-9]{1,5})$/i); // deck.html.txt -> html
    if (m && m[1].toLowerCase() !== 'txt') return m[1].toLowerCase();
    const head = text.slice(0, 2000).replace(/^﻿/, '').trimStart();
    if (/^<!doctype html|^<html/i.test(head)) return 'html';
    if (/^<\?xml[\s\S]*<svg|^<svg/i.test(head)) return 'svg';
    if (/^[\[{]/.test(head)) { try { JSON.parse(text); return 'json'; } catch {} }
    if (/^---\n|^# /.test(head)) return 'md';
    if (/^\s*(@import|:root|[.#a-z][\w-]*\s*\{)/i.test(head) && !/</.test(head)) return 'css';
    return null;
}

// Takes a path to a .txt file; if a format is detected, writes a copy with the right extension and returns its path
function restoreFormat(file) {
    if (!/\.txt$/i.test(file)) return null;
    const text = fs.readFileSync(file, 'utf8');
    const ext = realExtension(path.basename(file), text);
    if (!ext) return null;
    const base = file.replace(/\.txt$/i, '').replace(new RegExp(`\.${ext}$`, 'i'), '');
    const out = `${base}.${ext}`;
    fs.writeFileSync(out, text);
    return out;
}

module.exports = { restoreFormat, realExtension };

// Manual use: node restore-format.js inbox/some-file.txt
if (require.main === module) {
    for (const f of process.argv.slice(2)) console.log(f, '->', restoreFormat(f) || 'unchanged');
}
