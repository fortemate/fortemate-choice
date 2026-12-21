import { expect, test } from 'vitest';
import {
	creation,
	identify,
	newGame,
	parseCommand,
	play,
	startTurn,
	state,
	variant,
	type Game,
} from '../game.ts';
import type { Action, DicePair } from '../../src/lib/laboratory/protocol';

function sample(pair: DicePair, other: DicePair = [1, 1]) {
	const g = newGame({ Fischer: { initialSeconds: 60, incrementSeconds: 3 } }, 0);
	g.seeds = { White: 'a'.repeat(32), Black: 'b'.repeat(32) };
	startTurn(g, 0);
	g.hidden = [pair, other];
	return g;
}
function step(g: Game, action: Action, now: number) {
	return play(g, g.active, { expectedVersion: g.version, commandId: 'unit', action }, now);
}
function reveal(g: Game) {
	step(g, { RollFirst: {} }, 1000);
	step(g, { RollSecond: {} }, 2000);
}
function choose(g: Game) {
	reveal(g);
	return step(g, { ChoosePair: { pairIndex: 0 } }, 3000);
}

test('only the choice phase exposes both legal trees, including a blocked offer', () => {
	const g = sample([5, 5], [1, 5]);
	expect(state(g, 0).lab.offerTrees).toBeUndefined();
	step(g, { RollFirst: {} }, 1000);
	expect(state(g, 1000).lab.offerTrees).toBeUndefined();
	step(g, { RollSecond: {} }, 2000);
	const both = state(g, 2000);
	expect(both.legalMoves).toBeNull();
	expect(both.lab.offerTrees?.[0]).toEqual({});
	expect(both.lab.offerTrees?.[1].e2e4).toHaveProperty('d1h5');
	step(g, { ChoosePair: { pairIndex: 1 } }, 3000);
	const selected = state(g, 3000);
	expect(selected.lab.offerTrees).toBeUndefined();
	expect(selected.legalMoves).toEqual(both.lab.offerTrees?.[1]);
});

test('the continuation selects the whole offer and credits the clock and draw exactly once', () => {
	for (const [pairIndex, second] of [
		[0, 'd1h5'],
		[1, 'f1b5'],
	] as const) {
		const g = sample([1, 5], [1, 3]);
		reveal(g);
		const offers = g.turn.offers;
		const trees = state(g, 2000).lab.offerTrees;
		expect(trees?.[pairIndex].e2e4).toHaveProperty(second);
		expect(trees?.[1 - pairIndex].e2e4).not.toHaveProperty(second);
		const moves = ['e2e4', second] as const;
		const action = { SubmitChoiceTurn: { pairIndex, moves, offerDraw: true } };
		expect(step(g, action, 5000)).toEqual({
			turnNumber: 0,
			activeColor: 'w',
			offers,
			selectedPairIndex: pairIndex,
			dice: offers[pairIndex],
			moves,
			fenAfter: g.dfen,
		});
		expect(g.ply).toBe(1);
		expect(g.active).toBe('Black');
		expect(g.clocks).toEqual({ white: 58000, black: 60000 });
		expect(state(g, 5000).lab.offerTrees).toBeUndefined();
		expect(g.pending).toBe(true);
		expect(step(g, { RollFirst: {} }, 6000)).toBe('WrongStage');
	}
});

test('a move from each of two disjoint offers cannot form a new pair', () => {
	const g = sample([1, 5], [2, 4]);
	reveal(g);
	const before = structuredClone(g);
	for (const pairIndex of [0, 1] as const) {
		const action = { SubmitChoiceTurn: { pairIndex, moves: ['e2e4', 'g1f3'] } } as const;
		expect(step(g, action, 3000)).toBe('InvalidCommand');
		expect(g).toEqual(before);
	}
});

test('incomplete and mismatched paths cannot lock in a pair or consume a draw offer', () => {
	const g = sample([1, 5], [1, 3]);
	g.armed.White = true;
	reveal(g);
	const before = structuredClone(g);
	for (const moves of [['e2e4'], ['e2e4', 'f1b5']] as const) {
		expect(step(g, { SubmitChoiceTurn: { pairIndex: 0, moves } }, 3000)).toBe('InvalidCommand');
		expect(g).toEqual(before);
	}
	expect(
		step(g, { SubmitChoiceTurn: { pairIndex: 1, moves: ['e2e4', 'f1b5'] } }, 4000),
	).toMatchObject({ selectedPairIndex: 1 });
	expect(g.pending).toBe(true);
	expect(g.armed.White).toBe(false);
});

test('the same knight move can finish one offer while requiring the rook for the other', () => {
	const g = sample([2, 3], [2, 4]);
	const action = { SubmitChoiceTurn: { pairIndex: 0, moves: ['g1f3'] } } as const;
	expect(step(g, action, 500)).toBe('WrongStage');
	reveal(g);
	const trees = state(g, 2000).lab.offerTrees;
	expect(trees?.[0].g1f3).toEqual({});
	expect(trees?.[1].g1f3).toEqual({ h1g1: {} });
	const locked = structuredClone(g);
	step(locked, { ChoosePair: { pairIndex: 1 } }, 3000);
	expect(step(locked, action, 4000)).toBe('WrongStage');
	expect(step(g, { SubmitChoiceTurn: { pairIndex: 1, moves: ['g1f3'] } }, 3000)).toBe(
		'InvalidCommand',
	);
	expect(step(g, action, 4000)).toMatchObject({ selectedPairIndex: 0, moves: ['g1f3'] });
});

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

test('create accepts only the pinned casual variant and exact clock shapes', () => {
	const request = {
		white: crypto.randomUUID(),
		black: crypto.randomUUID(),
		rated: false,
		variant,
		labProtocolVersion: 1,
		timeControl: { Unlimited: {} },
	};
	for (const timeControl of [
		request.timeControl,
		{ Fischer: { initialSeconds: 30, incrementSeconds: 1 } },
		{ PerMove: { secondsPerMove: 5 } },
		{ SuddenDeath: { initialSeconds: 60 } },
	])
		expect(creation({ ...request, timeControl })).toEqual(timeControl);
	for (const change of [
		{ white: 1 },
		{ black: 'invalid' },
		{ rated: true },
		{ extra: false },
		{ variant: { ...variant, revision: 2 } },
		{ variant: { ...variant, id: 'other' } },
		{ labProtocolVersion: 2 },
		{ timeControl: null },
		{ timeControl: { Fischer: { initialSeconds: 60, incrementSeconds: 86401 } } },
		{ timeControl: { SuddenDeath: { initialSeconds: 30, extra: true } } },
		{ timeControl: { PerMove: { secondsPerMove: 5, extra: true } } },
	])
		expect(creation({ ...request, ...change })).toBeUndefined();
});

test('seat tokens are scoped to one game', () => {
	const game = sample([1, 2]);
	expect(identify(game, game.tokens.Black)).toBe('Black');
	expect(identify(game, sample([1, 2]).tokens.White)).toBeUndefined();
	expect(identify(game, game.tokens.White.slice(1))).toBeUndefined();
});

test('commands accept one or two moves and normalize optional draw intent', () => {
	const envelope = { commandId: 'play_1', expectedVersion: 1 };
	const submit = (value: unknown) => parseCommand({ ...envelope, action: { SubmitTurn: value } });
	expect(submit({ moves: ['a7a8q'] })).toEqual({
		...envelope,
		action: { SubmitTurn: { moves: ['a7a8q'], offerDraw: false } },
	});
	const turn = { moves: ['e2e4', 'g1f3'], offerDraw: true };
	expect(submit(turn)).toEqual({ ...envelope, action: { SubmitTurn: turn } });
	for (const moves of [null, [], ['e2e4', 'e4e5', 'a2a3'], ['e8e9'], [1]]) {
		expect(submit({ moves })).toBe('InvalidCommand');
	}
	expect(submit({ ...turn, offerDraw: 1 })).toBe('InvalidCommand');
	expect(submit({ ...turn, extra: 1 })).toBe('InvalidCommand');
	const command = { ...envelope, action: { ChoosePair: { pairIndex: 1 } } };
	expect(parseCommand(command)).toEqual(command);
	expect(parseCommand({ ...envelope, action: { ChoosePair: { pairIndex: 2 } } })).toBe(
		'InvalidPairIndex',
	);
	for (const change of [
		{ commandId: 1 },
		{ commandId: 'x'.repeat(65) },
		{ expectedVersion: -1 },
		{ expectedVersion: 1.1 },
		{ expectedVersion: '1' },
		{ action: { RollFirst: {}, RollSecond: {} } },
		{ action: { RollFirst: { extra: 0 } } },
	])
		expect(parseCommand({ ...command, ...change })).toBe('InvalidCommand');
});

test('board-first commands require an exact pair index and a nonempty UCI path', () => {
	const envelope = { commandId: 'board_1', expectedVersion: 3 };
	const submit = (value: unknown) =>
		parseCommand({ ...envelope, action: { SubmitChoiceTurn: value } });
	const turn = { pairIndex: 1, moves: ['e2e4', 'f1b5'], offerDraw: true };
	expect(submit(turn)).toEqual({ ...envelope, action: { SubmitChoiceTurn: turn } });
	expect(submit({ pairIndex: 0, moves: ['a7a8q'] })).toEqual({
		...envelope,
		action: { SubmitChoiceTurn: { pairIndex: 0, moves: ['a7a8q'], offerDraw: false } },
	});
	for (const pairIndex of [-1, 2, '0', null])
		expect(submit({ ...turn, pairIndex })).toBe('InvalidPairIndex');
	for (const moves of [[], ['e2e4', 'f1b5', 'b5a4'], ['e2e9'], [1], null])
		expect(submit({ ...turn, moves })).toBe('InvalidCommand');
	expect(submit({ ...turn, offerDraw: 1 })).toBe('InvalidCommand');
	expect(submit({ ...turn, extra: true })).toBe('InvalidCommand');
});

test('rejected rolls cannot reveal dice or mutate a waiting or active game', () => {
	const g = newGame({ Unlimited: {} }, 0);
	const action = { RollFirst: {} };
	expect(step(g, action, 0)).toBe('NotReady');
	g.seeds = { White: 'a'.repeat(32), Black: 'b'.repeat(32) };
	startTurn(g, 0);
	const before = structuredClone(g);
	expect(play(g, 'White', { expectedVersion: 1, commandId: 'old', action }, 10)).toBe(
		'StaleVersion',
	);
	expect(step(g, { RollSecond: {} }, 20)).toBe('WrongStage');
	expect(g).toEqual(before);
	expect(state(g, 20).lab.turn.offers).toEqual([]);
});

test('a per-move clock resets on pass and a sudden-death clock keeps elapsed time', () => {
	for (const game of [
		newGame({ PerMove: { secondsPerMove: 10 } }, 0),
		newGame({ SuddenDeath: { initialSeconds: 10 } }, 0),
	]) {
		game.seeds = { White: 'a'.repeat(32), Black: 'b'.repeat(32) };
		startTurn(game, 0);
		game.hidden = [
			[6, 6],
			[5, 5],
		];
		choose(game);
		expect(state(game, 4500).clocks).toEqual({
			white: 'PerMove' in game.timeControl ? 10000 : 7000,
			black: 10000,
		});
	}
});

test('the last allowed ply draws the game and freezes the clocks', () => {
	const game = sample([6, 6]);
	game.ply = 4999;
	choose(game);
	expect(game.status).toEqual({ Ended: { over: { result: { Draw: {} }, termination: 'Draw' } } });
	expect(step(game, { RollFirst: {} }, 3500)).toBe('GameEnded');
	expect(state(game, 60000).clocks).toEqual(state(game, 3000).clocks);
});
