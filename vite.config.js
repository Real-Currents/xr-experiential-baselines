import * as fs from 'fs';
import * as path from 'path';
import { NodeGlobalsPolyfillPlugin } from "@esbuild-plugins/node-globals-polyfill";
import { NodeModulesPolyfillPlugin } from "@esbuild-plugins/node-modules-polyfill";
import basicSsl from "@vitejs/plugin-basic-ssl";
import shader from 'rollup-plugin-shader';
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAssetSource, assetBaseFor, joinAssetUrl } from "./src/config/assetBaseCore.js";


const __dirname = dirname(fileURLToPath(import.meta.url));
const verge3dRoot = resolve(__dirname, "public/libs/verge3d");
const jsmRoot = resolve(__dirname, "public/libs/jsm");
const iwsdkRoot = resolve(__dirname, "../immersive-web-sdk/packages");

const local_certs = (fs.existsSync('./certs'));

/**
 * IPFS: same-origin /ipfs and /ipns paths are proxied to the local Kubo gateway. Target must be
 * 127.0.0.1, not localhost: for a "localhost" Host header Kubo acts as a subdomain gateway and
 * 301-redirects /ipfs/<cid> to <cid>.ipfs.localhost. Range requests pass through (206).
 */
const IPFS_GATEWAY = 'http://127.0.0.1:8080';
const ipfsProxy = {
    '/ipfs': { target: IPFS_GATEWAY, changeOrigin: true },
    '/ipns': { target: IPFS_GATEWAY, changeOrigin: true },
};

/**
 * Rewrites index.html's <source src="assets/..."> to the IPFS asset base at serve/build time,
 * from the same manifest and rule as src/config/assetBase.js, so preload="auto" never starts
 * on the public/ copies. VITE_ASSET_SOURCE=local (shell env) keeps public/ paths.
 * `?assets=local` can only be known in the browser: a small inline script right after the
 * media elements switches them back to public/ (data-local-src) and reloads them.
 */
function ipfsAssetsHtml () {
    return {
        name: 'ipfs-assets-html',
        transformIndexHtml: {
            order: 'post',
            handler (html) {
                let root = null;
                try {
                    root = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'src/config/ipfs-manifest.json'), 'utf8')).root;
                } catch (e) { /* no manifest: local */ }
                const base = assetBaseFor(resolveAssetSource({ env: process.env.VITE_ASSET_SOURCE, root }), root);
                if (!base) return html;
                let n = 0;
                // "assets/…", "./assets/…" or "/assets/…": with a query string in the page URL,
                // Vite's own HTML transform has already made the path absolute by now.
                html = html.replace(/(<source\b[^>]*?\bsrc=")((?:\.?\/)?assets\/[^"]+)"/g, (m, pre, p) => {
                    n++;
                    return `${pre}${joinAssetUrl(base, p)}" data-local-src="${p}"`;
                });
                if (n === 0) return html;
                const fallback = `<script>/* ?assets=local: back to public/ (see vite.config.js ipfsAssetsHtml) */
if (new URLSearchParams(location.search).get('assets') === 'local') {
\tdocument.querySelectorAll('source[data-local-src]').forEach(function (s) { s.src = s.dataset.localSrc; });
\tdocument.querySelectorAll('video, audio').forEach(function (m) { m.load(); });
}</script>`;
                // Right after the last media element, so it runs as soon as they exist.
                const at = html.lastIndexOf('</audio>');
                return at < 0 ? html.replace('</body>', `${fallback}\n</body>`)
                    : html.slice(0, at + 8) + '\n' + fallback + html.slice(at + 8);
            },
        },
    };
}

export default {
    base: "",
    build: {
        // npm run build:ipfs: public/ is already on IPFS (and assets/videos is a ~9 GB symlink).
        copyPublicDir: process.env.IPFS_BUILD !== '1',
        rollupOptions: {
            input: {
                app: path.resolve(__dirname, './src/main.js'),
                main: path.resolve(__dirname, 'index.html'),
            },
        },
    },
    define: {
       // "process.env.MapboxAccessToken": JSON.stringify(process.env.MapboxAccessToken)
    },
    optimizeDeps: {
        esbuildOptions: {
            plugins: [
                NodeGlobalsPolyfillPlugin({
                    process: true,
                    buffer: true
                }),
                NodeModulesPolyfillPlugin()
            ]
        }
    },
    resolve: {
        alias: [
            {
                find: "@iwsdk/core",
                replacement: resolve(iwsdkRoot, "core/dist/index.js")
            },
            {
                find: "@iwsdk/xr-input",
                replacement: resolve(iwsdkRoot, "xr-input/dist/index.js")
            },
            {
                find: "@iwsdk/locomotor",
                replacement: resolve(iwsdkRoot, "locomotor/dist/index.js")
            },
            {
                find: "@iwsdk/glxf",
                replacement: resolve(iwsdkRoot, "glxf/dist/index.js")
            },
            // Import maps in public/*.html are not applied during Vite's dep scan;
            // mirror webxr_vr_layers.v3d.html so bare "v3d" / "v3d/addons/*" resolve.
            {
                find: /^v3d\/addons\/(.*)$/,
                replacement: `${jsmRoot}/$1`
            },
            {
                find: "v3d",
                replacement: resolve(verge3dRoot, "build/v3d.module.js")
            },
            {
                find: "./runtimeConfig", replacement: "./runtimeConfig.browser"
            },
            {
                find: "util",
                replacement: "rollup-plugin-node-polyfills/polyfills/util"
            }
        ]
    },
    plugins: (!!local_certs) ? [
        ipfsAssetsHtml(),
        shader({
            // All match files will be parsed by default,
            // but you can also specifically include/exclude files
            include: [
                '**/*.glsl',
                '**/*.vs',
                '**/*.fs'
            ],
            // specify whether to remove comments
            removeComments: true,   // default: true
        })
    ] : [
        /* If certs not available, use basicSsl plugin as workaround for HTTPS */
        basicSsl({
            name: 'test',
        }),
        ipfsAssetsHtml(),
        shader({
            // All match files will be parsed by default,
            // but you can also specifically include/exclude files
            include: [
                '**/*.glsl',
                '**/*.vs',
                '**/*.fs'
            ],
            // specify whether to remove comments
            removeComments: true,   // default: true
        })
    ],
    server: (!!local_certs) ? {
        https: {
            key: fs.readFileSync('certs/privkey.pem'), // make certs symbolic link to dir with certification files
            cert: fs.readFileSync('certs/fullchain.pem'), // make certs symbolic link to dir with certification files
        },
        host: 'dev.real-currents.com', // Allow external access
        port: 5173,
        proxy: ipfsProxy,
    } : {
        https: true, // Use in combo with basicSsl plugin; not needed for Vite 5+
        proxy: ipfsProxy,
    },
    preview: {
        proxy: ipfsProxy,
    }
};
