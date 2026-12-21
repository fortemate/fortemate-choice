import { createHmac } from 'node:crypto';
import { Buffer } from 'node:buffer';
import type { DicePair, Die } from '../src/lib/laboratory/protocol';

export const algorithm = 'choice-2x2d6-hmac-sha256-v1';

// Both offers use independent streams under the same game commitment.
export function offers(
	seed: string,
	white: string,
	black: string,
	ply: number,
): [DicePair, DicePair] {
	function field(s: string) {
		const bytes = Buffer.from(s);
		const len = Buffer.alloc(4);
		len.writeUInt32BE(bytes.length);
		return Buffer.concat([len, bytes]);
	}
	const index = Buffer.alloc(8);
	index.writeBigUInt64BE(BigInt(ply));
	const base = Buffer.concat([Buffer.from(algorithm + '\0'), field(white), field(black), index]);
	function pair(slot: number): DicePair {
		const suffix = Buffer.alloc(5);
		suffix[0] = slot;
		const dice: Die[] = [];
		for (let block = 0; block <= 0xffffffff; block++) {
			suffix.writeUInt32BE(block, 1);
			const digest = createHmac('sha256', Buffer.from(seed, 'hex'))
				.update(base)
				.update(suffix)
				.digest();
			for (const byte of digest) {
				if (byte >= 252) continue;
				dice.push((1 + (byte % 6)) as Die);
				if (dice.length === 2) return [dice[0], dice[1]];
			}
		}
		throw new Error('Dice stream exhausted');
	}
	return [pair(0), pair(1)];
}
