import { expect, test } from 'vitest';
import { newGame, play, startTurn, state, type Game } from '../game.ts';
import type { Action, DicePair } from '../../src/lib/laboratory/protocol';

function sample(pair: DicePair) {
	const g = newGame({ Fischer: { initialSeconds: 60, incrementSeconds: 3 } }, 0);
	g.seeds = { White: 'a'.repeat(32), Black: 'b'.repeat(32) };
	startTurn(g, 0);
	g.hidden = [pair, [1, 1]];
	return g;
}
function step(g: Game, action: Action, now: number) {
	return play(g, g.active, { expectedVersion: g.version, commandId: 'unit', action }, now);
}
function choose(g: Game) {
	step(g, { RollFirst: {} }, 1000);
	step(g, { RollSecond: {} }, 2000);
	return step(g, { ChoosePair: { pairIndex: 0 } }, 3000);
}

test('a blocked choice passes once, credits Fischer once and gates a pending draw', () => {
	const g = sample([5, 5]);
	g.armed.White = true;
	const record = choose(g);
	expect(record).toMatchObject({ moves: [], selectedPairIndex: 0, dice: [5, 5] });
	expect(g.ply).toBe(1);
	expect(g.active).toBe('Black');
	expect(g.pending).toBe(true);
	expect(step(g, { RollFirst: {} }, 3100)).toBe('WrongStage');
	expect(state(g, 3100).clocks).toEqual({ white: 60000, black: 60000 });
	expect(state(g, 5500).clocks?.black).toBe(59000);
});
test('a partial path cannot consume one of two playable dice or reset the clock', () => {
	const g = sample([1, 2]);
	expect(choose(g)).toBeUndefined();
	expect(step(g, { SubmitTurn: { moves: ['e2e4'] } }, 4000)).toBe('InvalidCommand');
	expect(g.ply).toBe(0);
	expect(state(g, 4000).clocks?.white).toBe(56000);
	expect(step(g, { SubmitTurn: { moves: ['e2e4', 'g1f3'] } }, 5000)).toMatchObject({
		moves: ['e2e4', 'g1f3'],
	});
	expect(g.clocks?.white).toBe(58000);
	expect(g.active).toBe('Black');
});
test('a king capture ends the turn early and preserves the offer for review', () => {
	const g = sample([4, 4]);
	g.dfen = '4k3/4R3/8/8/8/8/8/K7 w - - 0 1';
	choose(g);
	expect(step(g, { SubmitTurn: { moves: ['e7e8'] } }, 3100)).toMatchObject({ moves: ['e7e8'] });
	expect(g.turn).toMatchObject({ phase: 'Ended', selectedPairIndex: 0 });
	expect(g.status).toEqual({
		Ended: { over: { result: { Win: { side: 'White' } }, termination: 'KingCaptured' } },
	});
});
