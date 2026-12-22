import { fileURLToPath } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import { loadEnv, type ConfigEnv, type Plugin } from 'vite';
import { laboratoryConfig } from './vite.laboratory.config';
import { previewOrigin } from './hosting/preview-origin';
import { deploymentSettings } from './hosting/deployment-settings';

import { releaseOrigin } from './hosting/release-settings';
const repoRoot = fileURLToPath(new URL('./', import.meta.url));

function hostingFiles(): Plugin {
	return {
		name: 'choice-preview-files',
		enforce: 'post',
		applyToEnvironment: (environment) => environment.name === 'client',
		transformIndexHtml: {
			order: 'pre',
			handler: (html) => html.replace('src="/main.ts"', 'src="/laboratory/main.ts"'),
		},
		generateBundle(_options, bundle) {
			const entry = bundle['laboratory/index.html'];
			if (entry?.type === 'asset') {
				this.emitFile({ type: 'asset', fileName: 'index.html', source: entry.source });
				delete bundle['laboratory/index.html'];
			}
			// Cloudflare does not support the legacy 200 rewrite. The Worker limits SPA routes.
			delete bundle._redirects;
			const headers = bundle._headers;
			if (headers?.type !== 'asset') throw new Error('Missing client security headers');
			headers.source = String(headers.source) + '  Cache-Control: no-store\n';
		},
	};
}

export function hostingConfig(context: ConfigEnv) {
	const env = loadEnv(context.mode, repoRoot, 'CHOICE_');
	const releaseRooms = context.mode === 'choice-rooms-release';
	const rooms = releaseRooms || context.mode === 'choice-rooms';
	const privateApi = rooms ? null : deploymentSettings(context.mode, env).privateApi;
	const apiOrigin = releaseRooms
		? releaseOrigin(env)
		: rooms
			? 'http://127.0.0.1:8791'
			: (privateApi?.origin ?? previewOrigin(env.CHOICE_PREVIEW_API_URL ?? ''));
	const client = laboratoryConfig(context, apiOrigin);
	return {
		...client,
		define: {
			...client.define,
			'import.meta.env.HUNTER_ENABLED': JSON.stringify(
				String(releaseRooms && /^[a-f0-9]{64}$/.test(env.CHOICE_HUNTER_SHA256 ?? '')),
			),
		},
		root: repoRoot,
		plugins: [
			...client.plugins,
			hostingFiles(),
			cloudflare({ inspectorPort: false, remoteBindings: false, types: { includeRuntime: false } }),
		],
		build: {
			...client.build,
			outDir: fileURLToPath(new URL('./dist-hosting', import.meta.url)),
			rolldownOptions: {
				input: { index: fileURLToPath(new URL('./laboratory/index.html', import.meta.url)) },
			},
		},
		server: { host: '127.0.0.1', port: rooms ? 8791 : 8787, strictPort: true },
		preview: { host: '127.0.0.1', port: rooms ? 8791 : 8787, strictPort: true, cors: false },
	};
}
