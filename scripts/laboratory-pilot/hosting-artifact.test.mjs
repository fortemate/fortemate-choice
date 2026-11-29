import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostingArtifactFromBuild } from '../hosting-preview/artifact.mjs';

test('identifies the output produced by the current build', () => {
	for (const version of ['v0', 'v1']) {
		assert.equal(
			hostingArtifactFromBuild(
				`building\n.cloudflare/output/${version}/workers/default/index.js  1 kB\n`,
			),
			`.cloudflare/output/${version}`,
		);
	}
});

test('refuses missing, ambiguous, or unsupported output instead of hashing stale files', () => {
	for (const output of [
		'',
		'.cloudflare/output/v2/workers/a',
		'.cloudflare/output/v0/a\n.cloudflare/output/v1/b',
	]) {
		assert.throws(() => hostingArtifactFromBuild(output));
	}
});
