// Node test: asset base rule, manifest shape, and the index.html rewrite.
// Run: node scripts/ipfs-assets.test.mjs   (no daemon needed)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAssetSource, assetBaseFor, joinAssetUrl } from '../src/config/assetBaseCore.js';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const check = (name, ok, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
    if (!ok) failures++;
};

// ---- manifest ----------------------------------------------------------------------------
const manifest = JSON.parse(fs.readFileSync(path.join(PROJECT, 'src/config/ipfs-manifest.json'), 'utf8'));
const ROOT = manifest.root;
check('manifest root is CIDv1 (bafy...)', /^bafy[a-z2-7]{50,}$/.test(ROOT), ROOT);
check('manifest records add settings', manifest.cidVersion === 1 && manifest.rawLeaves === true && manifest.chunker === 'size-262144');
check('manifest generatedAt is an ISO time', !Number.isNaN(Date.parse(manifest.generatedAt)));
const files = Object.entries(manifest.files);
check('manifest lists files with cid and size', files.length > 0 && files.every(([, f]) => /^baf[a-z2-7]+$/.test(f.cid) && Number.isInteger(f.size) && f.size >= 0), `${files.length} files`);
check('no excluded files (*.bak) in manifest', !files.some(([p]) => /\.bak$/.test(p)));
for (const p of ['assets/videos/getup_full.av1.mp4', 'assets/videos/getup_full.audio.m4a', 'assets/videos/getup_full.desktop.h264.gop05.mp4', 'assets/glove_01.glb', 'assets/glove_02.glb', 'assets/material/textures/flower-1.jpg', 'assets/material/textures/mipmap-256.png']) {
    check(`manifest has ${p}`, !!manifest.files[p]);
}
const videos = files.filter(([p]) => p.startsWith('assets/videos/')).map(([p]) => p.split('/').pop());
check('only the listed videos are published', videos.length === 6, videos.join(', '));
// Sizes match the files on disk (the CID only identifies what was added; size is a cheap check).
const mismatched = files.filter(([p, f]) => { try { return fs.statSync(path.join(PROJECT, 'public', p)).size !== f.size; } catch { return true; } });
check('manifest sizes match public/', mismatched.length === 0, mismatched.slice(0, 3).map(([p]) => p).join(', '));

// ---- asset base rule ---------------------------------------------------------------------
check('default with root -> ipfs', resolveAssetSource({ root: ROOT }) === 'ipfs');
check('no root -> local', resolveAssetSource({ root: null }) === 'local');
check('?assets=local -> local', resolveAssetSource({ query: '?assets=local', root: ROOT }) === 'local');
check('env local -> local', resolveAssetSource({ env: 'local', root: ROOT }) === 'local');
check('?assets=ipfs beats env local', resolveAssetSource({ query: '?assets=ipfs', env: 'local', root: ROOT }) === 'ipfs');
check('?assets=ipfs without root -> local', resolveAssetSource({ query: '?assets=ipfs', root: null }) === 'local');

const ipfsBase = assetBaseFor('ipfs', ROOT);
check('ipfs base', ipfsBase === `/ipfs/${ROOT}/`, ipfsBase);
check('local base is empty', assetBaseFor('local', ROOT) === '');
const u = joinAssetUrl(ipfsBase, 'assets/videos/getup_full.av1.mp4');
check('ipfs url', u === `/ipfs/${ROOT}/assets/videos/getup_full.av1.mp4`, u);
check('ipfs url tolerates ./ and /', joinAssetUrl(ipfsBase, './assets/a.glb') === `/ipfs/${ROOT}/assets/a.glb` && joinAssetUrl(ipfsBase, '/assets/a.glb') === `/ipfs/${ROOT}/assets/a.glb`);
check('local url unchanged', joinAssetUrl('', 'assets/glove_01.glb') === 'assets/glove_01.glb');
check('ipns base works the same', joinAssetUrl('/ipns/example.com/', 'assets/x') === '/ipns/example.com/assets/x' && joinAssetUrl('/ipns/example.com', 'assets/x') === '/ipns/example.com/assets/x');

// ---- index.html rewrite (the Vite plugin) ------------------------------------------------
const { default: config } = await import(path.join(PROJECT, 'vite.config.js'));
const plugin = config.plugins.flat().find((p) => p && p.name === 'ipfs-assets-html');
check('vite config has the ipfs-assets-html plugin', !!plugin);
const html = fs.readFileSync(path.join(PROJECT, 'index.html'), 'utf8');
const saved = process.env.VITE_ASSET_SOURCE;
delete process.env.VITE_ASSET_SOURCE;
const out = plugin.transformIndexHtml.handler(html);
const sources = [...out.matchAll(/<source\b[^>]*?\ssrc="([^"]+)"/g)].map((m) => m[1]);
check('every <source> points at /ipfs/<root>/', sources.length >= 3 && sources.every((s) => s.startsWith(`/ipfs/${ROOT}/assets/`)), sources.join(' | '));
check('each keeps its public/ path for ?assets=local', (out.match(/data-local-src="assets\//g) || []).length === sources.length);
check('fallback script follows the media elements', out.indexOf('data-local-src]') > out.lastIndexOf('</audio>'));
check('every rewritten path is in the manifest', sources.every((s) => !!manifest.files[s.slice(`/ipfs/${ROOT}/`.length)]));
// Regression: with a query string in the page URL, Vite has already made the paths absolute
// ("/assets/…") before this plugin runs; "./assets/…" must work too.
for (const prefix of ['/', './']) {
    const variant = html.replace(/(<source\b[^>]*?\ssrc=")assets\//g, `$1${prefix}assets/`);
    const vout = plugin.transformIndexHtml.handler(variant);
    const vsrc = [...vout.matchAll(/<source\b[^>]*?\ssrc="([^"]+)"/g)].map((m) => m[1]);
    check(`src="${prefix}assets/…" is rewritten too`, vsrc.length === sources.length && vsrc.every((s) => s.startsWith(`/ipfs/${ROOT}/assets/`)) && vout.includes('data-local-src]'), vsrc[0]);
}
process.env.VITE_ASSET_SOURCE = 'local';
check('VITE_ASSET_SOURCE=local leaves index.html as is', plugin.transformIndexHtml.handler(html) === html);
if (saved === undefined) delete process.env.VITE_ASSET_SOURCE; else process.env.VITE_ASSET_SOURCE = saved;
check('proxy targets 127.0.0.1 (not localhost) in server and preview', config.server.proxy['/ipfs'].target === 'http://127.0.0.1:8080' && config.preview.proxy['/ipfs'].target === 'http://127.0.0.1:8080' && config.server.proxy['/ipns'].changeOrigin === true);

// ---- live dev server (optional: skipped if it isn't running) -----------------------------
// DEV_URL=https://localhost:5173 by default. Self-signed/local CA: TLS checks are off for this
// request only.
{
    const devUrl = process.env.DEV_URL || 'https://localhost:5173';
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    let reachable = true;
    for (const q of ['/', '/?video=full', '/?pipeline=buffer', '/?assets=local', '/index.html?video=full']) {
        let body;
        try {
            body = await (await fetch(devUrl + q, { signal: AbortSignal.timeout(5000) })).text();
        } catch (e) {
            reachable = false;
            break;
        }
        const srcs = [...body.matchAll(/<source\b[^>]*?\ssrc="([^"]+)"/g)].map((m) => m[1]);
        check(`dev server ${q}: <source> tags on /ipfs/<root>/ + fallback script`,
            srcs.length >= 3 && srcs.every((s) => s.startsWith(`/ipfs/${ROOT}/`)) && body.includes('data-local-src]'),
            `${srcs.length} sources, ${(body.match(/data-local-src="/g) || []).length} data-local-src`);
    }
    if (!reachable) console.log(`SKIP  dev server checks (${devUrl} not reachable)`);
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exitCode = failures ? 1 : 0;
