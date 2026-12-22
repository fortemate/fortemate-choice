import { bindings, exports as workerExports } from 'cf/config';
import { releaseOrigin } from '../hosting/release-settings.ts';
export function roomConfig(mode: string | undefined, env: Record<string, string | undefined>) {
	const live = mode === 'choice-rooms-release';
	if (!live && mode !== 'choice-rooms') throw new Error('Choose a room build explicitly');
	const name = live ? 'fortemate-choice-rooms' : 'choice-rooms-v1-local';
	const origin = live ? releaseOrigin(env) : 'http://127.0.0.1:8791';
	return {
		name,
		compatibilityDate: '2026-11-23',
		compatibilityFlags: ['nodejs_compat'],
		entrypoint: './edge/worker.ts',
		workersDev: false,
		previewUrls: false,
		domains: [],
		exports: { ChoiceRoom: workerExports.durableObject({ storage: 'sqlite' }) },
		env: {
			ASSETS: bindings.assets(),
			ROOM_ORIGIN: bindings.text(origin),
			HUNTER_SHA256: bindings.text(env.CHOICE_HUNTER_SHA256 || 'disabled'),
			ROOMS: bindings.durableObject({ worker: name, exportName: 'ChoiceRoom' }),
		},
		assets: { htmlHandling: 'none' as const, notFoundHandling: 'none' as const },
		observability: {
			enabled: true,
			redactQueryString: true,
			logs: { enabled: true, invocationLogs: false },
			traces: { enabled: true },
		},
	};
}
