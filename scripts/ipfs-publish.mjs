#!/usr/bin/env node
/**
 * Publish this app's assets (and optionally the built app) to the local IPFS node (Kubo).
 *
 *   node scripts/ipfs-publish.mjs assets       (npm run ipfs:publish)
 *       Adds public/ (minus EXCLUDE, plus only the VIDEOS listed) to IPFS, copying the bytes
 *       into ~/.ipfs (conventional `ipfs add`, not filestore). Arranges them in MFS at
 *       ASSETS_MFS with the same layout as public/, pins the root, unpins the previous root,
 *       and writes src/config/ipfs-manifest.json, which the app reads (src/config/assetBase.js).
 *
 *   node scripts/ipfs-publish.mjs app dist-ipfs   (last step of npm run build:ipfs)
 *       Builds APP_MFS: everything in the assets root (by reference, no new data) plus the
 *       built app (index.html and the hashed JS/CSS merged into assets/). Pins it, unpins the
 *       previous app root, writes src/config/ipfs-app.json. /ipfs/<appRoot>/index.html then
 *       runs the whole app from IPFS.
 *
 * Why two roots: the bundle embeds the assets root (it addresses assets as
 * /ipfs/<assetsRoot>/<path>). Putting the bundle inside that same folder would change the
 * root it embeds. So the assets folder has its own root, and the app folder contains it.
 *
 * The CID of a file depends on how it was added: CID version, raw leaves and chunker. They are
 * fixed below and recorded in the manifest; change them and every CID changes.
 *
 * Needs a running Kubo daemon (`ipfs` on PATH). Never runs `ipfs repo gc`; it only replaces its
 * own two MFS folders. Adding 2+ GB takes minutes; run it with nohup (see package.json).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---- editable settings -----------------------------------------------------------------

/** MFS folder that mirrors public/ (its CID is the "assets root" the app uses). */
const ASSETS_MFS = '/xr-experiential-baselines';
/** MFS folder for the built app + the assets (its CID is the "app root"). */
const APP_MFS = '/xr-experiential-baselines-app';

/** Files in public/ that are never published (matched against the path relative to public/). */
const EXCLUDE = [
    /\.bak$/,
    /(^|\/)\.DS_Store$/,
];

/** public/assets/videos holds ~9 GB; only these are published (the ones the app uses). */
const VIDEOS = [
    'getup_full.av1.mp4',
    'getup_full.av1.webm',
    'getup_full.audio.m4a',
    'getup_full.desktop.h264.gop05.mp4',
    'Lake_Champlain.mp4',
    'Lake_Champlain.webm',
];

/** How files are added. Changing any of these changes every CID. */
const CID_VERSION = 1;
const RAW_LEAVES = true;
/** Kubo's default chunker; not passed on the command line, recorded for the manifest. */
const CHUNKER = 'size-262144';

// ---- paths -------------------------------------------------------------------------------

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(PROJECT, 'public');
const MANIFEST = path.join(PROJECT, 'src/config/ipfs-manifest.json');
const APP_MANIFEST = path.join(PROJECT, 'src/config/ipfs-app.json');
const ROOT_FILE = path.join(PROJECT, '.claude-runs/ipfs/ipfs-root.cid');
const APP_ROOT_FILE = path.join(PROJECT, '.claude-runs/ipfs/ipfs-app-root.cid');

// ---- helpers -----------------------------------------------------------------------------

function ipfs (...args) {
    return execFileSync('ipfs', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const ADD_FLAGS = [`--cid-version=${CID_VERSION}`, ...(RAW_LEAVES ? ['--raw-leaves'] : []), '--pin=false', '--progress=false'];

/**
 * `ipfs add` a file or directory (run from `cwd`, given as a relative path). Returns the CID of
 * `rel` and a map of every regular file under it: { relPathFromCwd: cid }.
 */
function add (rel, cwd) {
    const isDir = fs.statSync(path.join(cwd, rel)).isDirectory();
    const out = execFileSync('ipfs', ['add', ...(isDir ? ['-r'] : []), ...ADD_FLAGS, rel], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const files = {};
    let topCid = null;
    // `ipfs add` names results from the basename of what was added ("x.jpeg", "material/...").
    const base = path.basename(rel);
    const parent = path.dirname(rel);
    for (const line of out.split('\n')) {
        const m = /^added (\S+) (.+)$/.exec(line.trim());
        if (!m) continue;
        const [, cid, name] = m;
        if (name === base) topCid = cid;
        const full = parent === '.' ? name : `${parent}/${name}`;
        if (fs.statSync(path.join(cwd, full)).isFile()) files[full] = cid;
    }
    if (!topCid) throw new Error(`ipfs add gave no CID for ${rel}`);
    return { cid: topCid, files };
}

/** Directory entries of `dir` (relative to public/) that are published. */
function publishedEntries (relDir) {
    return fs.readdirSync(path.join(PUBLIC, relDir)).filter((name) => {
        const rel = relDir ? `${relDir}/${name}` : name;
        return !EXCLUDE.some((re) => re.test(rel));
    });
}

/** Does a directory contain excluded files anywhere below it? */
function hasExcluded (relDir) {
    for (const name of fs.readdirSync(path.join(PUBLIC, relDir))) {
        const rel = `${relDir}/${name}`;
        if (EXCLUDE.some((re) => re.test(rel))) return true;
        const st = fs.statSync(path.join(PUBLIC, rel));
        if (st.isDirectory() && hasExcluded(rel)) return true;
    }
    return false;
}

function mkdirV1 (mfsPath) {
    ipfs('files', 'mkdir', `--cid-version=${CID_VERSION}`, mfsPath);
}

/** Replace MFS folder `target` by `staging` (rename), keeping data reachable through the pins. */
function swapIn (staging, target) {
    try { ipfs('files', 'stat', '--hash', target); ipfs('files', 'rm', '-r', target); } catch { /* not there yet */ }
    ipfs('files', 'mv', staging, target);
}

/** Pin the new root, then unpin the old one (only if the new pin succeeded and it differs). */
function repin (newRoot, oldRoot) {
    ipfs('pin', 'add', '--progress=false', newRoot);
    if (oldRoot && oldRoot !== newRoot) {
        try { ipfs('pin', 'rm', oldRoot); } catch (e) { console.warn(`note: could not unpin ${oldRoot}: ${e.message.split('\n')[0]}`); }
    }
}

function readJson (file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeFile (file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
}

// ---- assets ------------------------------------------------------------------------------

/** Add a public/ entry (file or folder) and copy it into MFS at `${stage}/${rel}`. */
function addEntry (rel, stage, files) {
    const abs = path.join(PUBLIC, rel);
    if (fs.statSync(abs).isDirectory() && hasExcluded(rel)) {
        // Can't add the folder in one go without the excluded files: rebuild it entry by entry.
        mkdirV1(`${stage}/${rel}`);
        for (const name of publishedEntries(rel)) addEntry(`${rel}/${name}`, stage, files);
        return;
    }
    const res = add(rel, PUBLIC);
    Object.assign(files, res.files);
    ipfs('files', 'cp', `/ipfs/${res.cid}`, `${stage}/${rel}`);
    console.log(`${res.cid}  ${rel}`);
}

function publishAssets () {
    const previous = readJson(MANIFEST);
    const stage = `${ASSETS_MFS}.staging`;
    try { ipfs('files', 'rm', '-r', stage); } catch { /* none */ }
    mkdirV1(stage);
    mkdirV1(`${stage}/assets`);
    mkdirV1(`${stage}/assets/videos`);

    const files = {};
    for (const name of publishedEntries('')) {
        if (name === 'assets') continue;
        addEntry(name, stage, files);
    }
    for (const name of publishedEntries('assets')) {
        if (name === 'videos') continue;
        addEntry(`assets/${name}`, stage, files);
    }
    for (const v of VIDEOS) addEntry(`assets/videos/${v}`, stage, files);

    // Make sure every folder MFS made is CIDv1 (mkdir --cid-version already does; this is cheap).
    for (const dir of ['assets/videos', 'assets', '']) ipfs('files', 'chcid', `--cid-version=${CID_VERSION}`, `${stage}${dir ? '/' + dir : ''}`);

    const root = ipfs('files', 'stat', '--hash', stage);
    swapIn(stage, ASSETS_MFS);
    repin(root, previous && previous.root);

    const manifest = {
        root,
        mfsPath: ASSETS_MFS,
        cidVersion: CID_VERSION,
        rawLeaves: RAW_LEAVES,
        chunker: CHUNKER,
        kubo: ipfs('version', '--number'),
        generatedAt: new Date().toISOString(),
        files: Object.fromEntries(Object.keys(files).sort().map((rel) => [rel, { cid: files[rel], size: fs.statSync(path.join(PUBLIC, rel)).size }])),
    };
    writeFile(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
    writeFile(ROOT_FILE, root + '\n');
    console.log(`ASSETS ROOT ${root}  (${Object.keys(files).length} files) -> ${path.relative(PROJECT, MANIFEST)}`);
}

// ---- app ---------------------------------------------------------------------------------

function publishApp (distDir) {
    const manifest = readJson(MANIFEST);
    if (!manifest || !manifest.root) throw new Error('no assets root: run `npm run ipfs:publish` first');
    const dist = path.resolve(PROJECT, distDir);
    if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error(`no index.html in ${dist}`);
    const previous = readJson(APP_MANIFEST);
    const stage = `${APP_MFS}.staging`;
    try { ipfs('files', 'rm', '-r', stage); } catch { /* none */ }
    mkdirV1(stage);

    // 1. The assets folder's entries, by reference (no data copied).
    if (ipfs('files', 'stat', '--hash', ASSETS_MFS) !== manifest.root) {
        throw new Error(`${ASSETS_MFS} no longer matches the manifest root ${manifest.root}; run \`npm run ipfs:publish\` first`);
    }
    for (const name of ipfs('files', 'ls', ASSETS_MFS).split('\n').filter(Boolean)) {
        ipfs('files', 'cp', `/ipfs/${manifest.root}/${name}`, `${stage}/${name}`);
    }
    // 2. The built app. dist/assets/* (hashed JS/CSS) merges into assets/.
    const files = {};
    const walk = (rel) => {
        for (const name of fs.readdirSync(path.join(dist, rel))) {
            const r = rel ? `${rel}/${name}` : name;
            const st = fs.statSync(path.join(dist, r));
            if (st.isDirectory()) {
                try { ipfs('files', 'stat', '--hash', `${stage}/${r}`); } catch { mkdirV1(`${stage}/${r}`); }
                walk(r);
            } else {
                try {
                    ipfs('files', 'stat', '--hash', `${stage}/${r}`);
                    throw new Error(`built file would overwrite a published asset: ${r}`);
                } catch (e) {
                    if (e.message.startsWith('built file')) throw e;
                }
                const res = add(r, dist);
                files[r] = { cid: res.cid, size: st.size };
                ipfs('files', 'cp', `/ipfs/${res.cid}`, `${stage}/${r}`);
            }
        }
    };
    walk('');
    ipfs('files', 'chcid', `--cid-version=${CID_VERSION}`, `${stage}/assets`);
    ipfs('files', 'chcid', `--cid-version=${CID_VERSION}`, stage);

    const appRoot = ipfs('files', 'stat', '--hash', stage);
    swapIn(stage, APP_MFS);
    repin(appRoot, previous && previous.appRoot);

    const app = {
        appRoot,
        assetsRoot: manifest.root,
        mfsPath: APP_MFS,
        cidVersion: CID_VERSION,
        rawLeaves: RAW_LEAVES,
        chunker: CHUNKER,
        generatedAt: new Date().toISOString(),
        files,
    };
    writeFile(APP_MANIFEST, JSON.stringify(app, null, 2) + '\n');
    writeFile(APP_ROOT_FILE, appRoot + '\n');
    console.log(`APP ROOT ${appRoot}  -> /ipfs/${appRoot}/index.html  (${path.relative(PROJECT, APP_MANIFEST)})`);
}

// ---- main --------------------------------------------------------------------------------

const [mode = 'assets', arg] = process.argv.slice(2);
if (mode === 'assets') publishAssets();
else if (mode === 'app') publishApp(arg || 'dist-ipfs');
else {
    console.error('usage: ipfs-publish.mjs assets | app <distDir>');
    process.exit(2);
}
console.log('DONE');
