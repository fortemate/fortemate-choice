import test from 'node:test';
import assert from 'node:assert/strict';
import { offers } from '../dice.ts';

// Public laboratory-dice-v1-vectors.json: ascending-alice-bob-turn-0.
test('ordered dice match the independent protocol fixture', () => {
	const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('hex');
	assert.deepEqual(offers(seed, 'alice', 'bob', 0), [
		[6, 3],
		[2, 5],
	]);
});
