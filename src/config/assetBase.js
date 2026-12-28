import { root as manifestRoot } from './ipfs-manifest.json';
import { resolveAssetSource, assetBaseFor, joinAssetUrl } from './assetBaseCore.js';

/**
 * One place that decides where asset bytes come from (see assetBaseCore.js).
 *
 * Default on this branch: IPFS, when src/config/ipfs-manifest.json has a root (written by
 * `npm run ipfs:publish`). `?assets=local` falls back to public/; the build-time env var
 * VITE_ASSET_SOURCE=local|ipfs sets the default. index.html's <source> tags are rewritten the
 * same way at serve/build time by the Vite plugin in vite.config.js.
 *
 * Only changes where the bytes come from, never how media is played or synced.
 */

export const ASSET_SOURCE = resolveAssetSource({
    // ?assets= is a dev-server switch only. A built page ignores it, so its asset references
    // are fixed at build time: plain relative paths (npm run build / build:ipfs set
    // VITE_ASSET_SOURCE=local), resolved inside whatever folder served index.html.
    query: (typeof window !== 'undefined' && import.meta.env && import.meta.env.DEV) ? window.location.search : '',
    env: import.meta.env && import.meta.env.VITE_ASSET_SOURCE,
    root: manifestRoot,
});

let base = assetBaseFor(ASSET_SOURCE, manifestRoot);

/** URL for an asset path relative to public/, e.g. assetUrl('assets/glove_01.glb'). */
export function assetUrl (assetPath) {
    return joinAssetUrl(base, assetPath);
}

/** For a later stable name: setAssetBase('/ipns/<name>/'). */
export function setAssetBase (newBase) {
    base = newBase || '';
}

export function getAssetBase () {
    return base;
}

export const IPFS_ASSETS_ROOT = manifestRoot;
