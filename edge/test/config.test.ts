// @vitest-environment node
import { expect, test } from 'vitest';
import { roomConfig } from '../config.ts';

test('room builds isolate local state and require an explicit release origin', () => {
	const env = { CHOICE_RELEASE_ORIGIN: 'https://choice.example.test' };
	expect(() => roomConfig(undefined, env)).toThrow();
	expect(() => roomConfig('choice-rooms-release', {})).toThrow();
	const local = roomConfig('choice-rooms', env);
	const release = roomConfig('choice-rooms-release', env);
	expect(local.name).not.toBe(release.name);
	expect(local.env.ROOM_ORIGIN).not.toEqual(release.env.ROOM_ORIGIN);
	expect(release).toMatchObject({ workersDev: false, previewUrls: false, domains: [] });
});
