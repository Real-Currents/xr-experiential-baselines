/**
 * Where the app's assets come from: pure logic, no imports, so Node tests and the Vite config
 * can use it too. The app uses ./assetBase.js, which feeds it the manifest and the page URL.
 *
 * Sources:
 *   'ipfs'  - `/ipfs/<root>/<path>`: same-origin path, proxied by Vite to the local Kubo
 *             gateway in dev, or served directly when the app itself is loaded from a gateway.
 *   'local' - `<path>` unchanged: served from public/ as before.
 * A base can also be set explicitly, e.g. `/ipns/<name>/` once a stable name exists (IPNS or
 * DNSLink); nothing outside this file builds /ipfs/ paths.
 */

/** @returns {'ipfs'|'local'} */
export function resolveAssetSource ({ query = '', env = '', root = null } = {}) {
    const fromQuery = new URLSearchParams(query).get('assets');
    const wanted = fromQuery || env || '';
    if (wanted === 'local') return 'local';
    if (wanted === 'ipfs') return root ? 'ipfs' : 'local';
    return root ? 'ipfs' : 'local';
}

/** Base prefix for a source: '' for local, '/ipfs/<root>/' for IPFS. */
export function assetBaseFor (source, root) {
    return source === 'ipfs' && root ? `/ipfs/${root}/` : '';
}

/** Join a base and an asset path relative to public/ ('assets/x.glb', './assets/x.glb', '/assets/x.glb'). */
export function joinAssetUrl (base, assetPath) {
    const rel = String(assetPath).replace(/^\.?\//, '');
    if (!base) return rel;
    return base.endsWith('/') ? base + rel : `${base}/${rel}`;
}
