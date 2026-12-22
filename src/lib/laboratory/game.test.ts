/**
 * Pins the laboratory client's server-authoritative command and draft rules. Legal move fixtures
 * come from the real rules package, while the transport is injected so receipts and snapshots can
 * be delivered independently and in adversarial order.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiceChess as Engine } from '@fortemate/dicechess-engine';
import { DiceChess } from '@fortemate/dicechess-engine/rules';
import type { MoveTree } from '../moveTreeWalker';
import type { LaboratoryApi, LaboratoryGameState } from './api';
import { LaboratoryGame } from './game.svelte';
import type { CommandFrame, DicePair, PairIndex, PublicTurn } from './protocol';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const gameId = 'a12b3456-7890-4abc-def0-1234567890ab';
const commandId = 'b12b3456-7890-4abc-def0-1234567890ab';

function treeFor(dfen: string): MoveTree {
	const tree: MoveTree = {};
	for (const move of DiceChess.getLegalUciMoves(dfen)) {
		const next = DiceChess.applyMove(dfen, move.slice(0, 2), move.slice(2, 4), move[4]);
		if (!next) continue;
		const diceLeft = next.split(/\s+/)[6] ?? '';
		const kingCaptured = (next.split(/\s+/)[0].match(/k/gi) ?? []).length < 2;
		tree[move] = diceLeft && !kingCaptured ? treeFor(next) : {};
	}
	return tree;
}

function turn(phase: PublicTurn['phase']): PublicTurn {
	switch (phase) {
		case 'AwaitingPlayers':
		case 'AwaitingFirstRoll':
			return { phase, offers: [], selectedPairIndex: null };
		case 'AwaitingSecondRoll':
			return { phase, offers: [[2, 2]], selectedPairIndex: null };
		case 'AwaitingPairChoice':
			return {
				phase,
				offers: [
					[2, 2],
					[2, 2],
				],
				selectedPairIndex: null,
			};
		case 'PlayingSelectedPair':
			return {
				phase,
				offers: [
					[2, 2],
					[2, 2],
				],
				selectedPairIndex: 0,
			};
		case 'Ended':
			return { phase, offers: [], selectedPairIndex: null };
	}
}

function state(
	phase: PublicTurn['phase'] = 'PlayingSelectedPair',
	overrides: Partial<LaboratoryGameState> = {},
): LaboratoryGameState {
	const dfen = overrides.dfen ?? `${START} NN`;
	return {
		version: 7,
		dfen,
		activeSeat: 'White',
		dicePending: true,
		status: { Active: {} },
		clocks: { white: 600_000, black: 600_000 },
		players: {
			white: { kind: 'Human', name: null },
			black: { kind: 'Human', name: null },
		},
		rated: false,
		ratingDomain: 'casual',
		timeControl: { Fischer: { initialSeconds: 600, incrementSeconds: 10 } },
		commit: 'ab'.repeat(32),
		lab: {
			variant: { id: 'choice-2x2d6', revision: 1 },
			protocolVersion: 1,
			provenance: {
				rulesVersion: '0.18.2',
				diceAlgorithm: 'choice-2x2d6-hmac-sha256-v1',
			},
			turn: turn(phase),
		},
		legalMoves: phase === 'PlayingSelectedPair' ? treeFor(dfen) : null,
		...overrides,
	};
}

function setup(initial = state()) {
	const send = vi.fn((_command: unknown) => true);
	const moves = vi.fn();
	const api = { moves } as unknown as LaboratoryApi;
	const game = new LaboratoryGame(api, () => gameId, send);
	game.connected = true;
	game.accept(initial, 'White');
	return { game, send, moves };
}

function choice(first: DicePair, second: DicePair, dfen = START) {
	const activeSeat = dfen.split(' ')[1] === 'w' ? 'White' : 'Black';
	const current = state('AwaitingPairChoice', { dfen, activeSeat, dicePending: false });
	const tree = (pair: DicePair) => {
		const dice = pair.map((die) => 'PNBRQK'[die - 1]).join('');
		const position = `${dfen} ${activeSeat === 'White' ? dice : dice.toLowerCase()}`;
		return Engine.getLegalTurnTree(position, { rollPolicy: 'choice-2x2d6' });
	};
	current.lab.turn = {
		phase: 'AwaitingPairChoice',
		offers: [first, second],
		selectedPairIndex: null,
	};
	current.lab.offerTrees = [tree(first), tree(second)];
	return current;
}

function expectChoice(
	send: ReturnType<typeof setup>['send'],
	pairIndex: PairIndex,
	...moves: string[]
) {
	expect(send).toHaveBeenCalledExactlyOnceWith({
		LabCommand: {
			commandId: expect.any(String),
			expectedVersion: 7,
			action: { SubmitChoiceTurn: { pairIndex, moves } },
		},
	});
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('Board-first pair choice', () => {
	it.each([
		{ next: 'd1e2', pairIndex: 0 },
		{ next: 'f1e2', pairIndex: 1 },
	] as const)(
		'resolves e2e4 by the source of $next and sends one atomic turn',
		({ next, pairIndex }) => {
			const current = choice([1, 5], [1, 3]);
			const { game, send } = setup(current);
			expect(game.moves.filter((m) => m === 'e2e4')).toHaveLength(1);
			game.move('e2e4');
			game.accept(current, 'White');
			expect(game.boardDfen.split(' ')[0]).toContain('/4P3/');
			expect(game.moves).toHaveLength(9);
			expect(game.moves).toEqual(expect.arrayContaining(['d1e2', 'f1e2']));
			expect(game.canFinish).toBe(false);
			game.finishTurn();
			expect(send).not.toHaveBeenCalled();
			game.move(next);
			game.move(next);
			expectChoice(send, pairIndex, 'e2e4', next);
		},
	);

	it.each([
		{ pairIndex: 1, moves: ['g1f3'] },
		{ pairIndex: 0, moves: ['g1f3', 'h1g1'] },
	] as const)('allows the short or long path $moves', ({ pairIndex, moves }) => {
		const { game, send } = setup(choice([2, 4], [2, 3]));
		game.move('g1f3');
		expect(game.canFinish).toBe(true);
		expect(game.moves).toEqual(['h1g1']);
		expect(send).not.toHaveBeenCalled();
		if (moves[1]) game.move(moves[1]);
		else game.finishTurn();
		game.finishTurn();
		expectChoice(send, pairIndex, ...moves);
	});

	it('never mixes offers and restores both roots after undo', () => {
		const { game, send } = setup(choice([1, 1], [2, 4]));
		game.move('e2e4');
		expect(game.moves).toContain('e4e5');
		game.move('g1f3');
		expect(game.draft).toEqual(['e2e4']);
		expect(send).not.toHaveBeenCalled();
		game.undoMove();
		expect(game.boardDfen.split(' ')[0]).toBe(START.split(' ')[0]);
		expect(game.moves).toEqual(expect.arrayContaining(['e2e4', 'g1f3']));
		game.move('g1f3');
		game.move('h1g1');
		expectChoice(send, 1, 'g1f3', 'h1g1');
	});

	it('keeps the first index when two identical offers allow the same pawn twice', () => {
		const { game, send } = setup(choice([1, 1], [1, 1]));
		game.move('e2e4');
		game.move('e4e5');
		expectChoice(send, 0, 'e2e4', 'e4e5');
	});

	it('restricts black drafts to the active seat and uses the black dice', () => {
		const current = choice([1, 5], [1, 3], START.replace(' w ', ' b '));
		const { game, send } = setup(current);
		expect(game.canMove).toBe(false);
		game.accept(current, 'Black');
		game.move('e7e5');
		game.move('f8c5');
		expectChoice(send, 1, 'e7e5', 'f8c5');
	});

	it('keeps a blocked offer available for a deliberate pass alongside a playable one', () => {
		const { game, send } = setup(choice([5, 4], [1, 2]));
		expect(game.moves).toContain('e2e4');
		expect(game.offerPlayable(0)).toBe(false);
		expect(game.canFinish).toBe(false);
		expect(send).not.toHaveBeenCalled();
		game.choosePair(0);
		expect(send.mock.calls[0][0]).toMatchObject({
			LabCommand: { action: { ChoosePair: { pairIndex: 0 } } },
		});
	});

	it('submits a king capture immediately even when the remaining die could move', () => {
		const { game, send } = setup(choice([2, 2], [6, 5], 'k7/8/8/8/8/8/8/Q3K3 w - - 0 1'));
		game.move('a1a8');
		expectChoice(send, 1, 'a1a8');
	});

	it('waits for the promotion piece before resolving a turn', () => {
		const { game, send } = setup(choice([1, 1], [2, 2], '4k3/P7/8/8/8/8/8/4K3 w - - 0 1'));
		game.move('a7a8');
		expect(game.draft).toEqual([]);
		expect(send).not.toHaveBeenCalled();
		game.move('a7a8n');
		expectChoice(send, 0, 'a7a8n');
	});

	it.each(['stale', 'resync'])('drops the local draft without replay on %s', (event) => {
		const current = choice([2, 3], [2, 4]);
		const { game, send } = setup(current);
		game.move('g1f3');
		if (event === 'stale') {
			game.finishTurn();
			const { LabCommand } = send.mock.calls[0][0] as CommandFrame;
			game.frame({ LabRejected: { commandId: LabCommand.commandId, code: 'StaleVersion' } });
		} else {
			game.status(false);
			game.finishTurn();
			game.status(true, true);
		}
		game.accept(current, 'White');
		expect(game.draft).toEqual([]);
		expect(game.canFinish).toBe(false);
		expect(game.moves).toContain('g1f3');
		expect(send).toHaveBeenCalledTimes(event === 'stale' ? 1 : 0);
	});
});

describe('LaboratoryGame', () => {
	it.each(['receipt first', 'state first'])('rolls both pairs with one action (%s)', (order) => {
		const { game, send } = setup(state('AwaitingFirstRoll'));
		game.rollDice();
		game.rollDice();
		const first = send.mock.calls[0][0] as CommandFrame;
		const receipt = {
			LabCommandApplied: { commandId: first.LabCommand.commandId, appliedVersion: 8 },
		};
		expect(first.LabCommand).toMatchObject({ expectedVersion: 7, action: { RollFirst: {} } });
		expect(game.rollingDice).toBe(true);
		if (order === 'receipt first') game.frame(receipt);
		else game.accept(state('AwaitingSecondRoll', { version: 8 }), 'White');
		expect(send).toHaveBeenCalledTimes(1);
		if (order === 'receipt first')
			game.accept(state('AwaitingSecondRoll', { version: 8 }), 'White');
		else game.frame(receipt);
		const second = send.mock.calls[1][0] as CommandFrame;
		expect(second.LabCommand).toMatchObject({ expectedVersion: 8, action: { RollSecond: {} } });
		expect(second.LabCommand.commandId).not.toBe(first.LabCommand.commandId);
		expect(game.pending).toBe(true);
		expect(game.rollingDice).toBe(true);
		game.frame(receipt);
		game.rollDice();
		game.choosePair(1);
		expect(send).toHaveBeenCalledTimes(2);
		game.frame({
			LabCommandApplied: { commandId: second.LabCommand.commandId, appliedVersion: 9 },
		});
		expect(game.pending).toBe(true);
		game.accept(state('AwaitingPairChoice', { version: 9 }), 'White');
		expect(game.pending).toBe(false);
		expect(game.rollingDice).toBe(false);
		expect(game.state?.lab.turn.selectedPairIndex).toBeNull();
		expect(send).toHaveBeenCalledTimes(2);
	});

	it('finishes an interrupted roll explicitly without repeating the first roll', () => {
		const { game, send } = setup(state('AwaitingSecondRoll'));
		game.rollDice();
		expect(send).toHaveBeenCalledExactlyOnceWith({
			LabCommand: { commandId: expect.any(String), expectedVersion: 7, action: { RollSecond: {} } },
		});
	});

	it.each(['before receipt', 'after receipt', 'after state', 'after second command'])(
		'cancels automatic rolls on disconnect %s and never resumes on resync',
		(when) => {
			const { game, send } = setup(state('AwaitingFirstRoll'));
			game.rollDice();
			const first = send.mock.calls[0][0] as CommandFrame;
			const receipt = {
				LabCommandApplied: { commandId: first.LabCommand.commandId, appliedVersion: 8 },
			};
			if (when === 'after receipt' || when === 'after second command') game.frame(receipt);
			if (when === 'after state' || when === 'after second command')
				game.accept(state('AwaitingSecondRoll', { version: 8 }), 'White');
			const count = send.mock.calls.length;
			game.status(false);
			expect(game.rollingDice).toBe(false);
			game.frame(receipt);
			game.accept(state('AwaitingSecondRoll', { version: 8 }), 'White');
			game.status(true, true);
			game.frame(receipt);
			expect(game.pending).toBe(false);
			expect(send).toHaveBeenCalledTimes(count);
			game.rollDice();
			expect(send).toHaveBeenCalledTimes(count + 1);
			expect(send.mock.lastCall?.[0]).toMatchObject({ LabCommand: { action: { RollSecond: {} } } });
		},
	);

	it.each(['stale version', 'unexpected phase', 'different seat', 'ended'])(
		'does not continue after a %s state',
		(change) => {
			const { game, send } = setup(state('AwaitingFirstRoll'));
			game.rollDice();
			const first = send.mock.calls[0][0] as CommandFrame;
			const next = state(
				change === 'unexpected phase' ? 'AwaitingPairChoice' : 'AwaitingSecondRoll',
				{
					version: change === 'stale version' ? 9 : 8,
					...(change === 'ended'
						? {
								status: {
									Ended: {
										over: {
											result: { Win: { side: 'Black' as const } },
											termination: 'Resign' as const,
										},
									},
								},
							}
						: {}),
				},
			);
			game.accept(next, change === 'different seat' ? 'Black' : 'White');
			game.frame({
				LabCommandApplied: { commandId: first.LabCommand.commandId, appliedVersion: 8 },
			});
			expect(game.rollingDice).toBe(false);
			expect(send).toHaveBeenCalledTimes(1);
		},
	);

	it('ignores an unrelated receipt and cancels continuation when the room changes', () => {
		let id = gameId;
		const send = vi.fn((_command: unknown) => true);
		const game = new LaboratoryGame({} as LaboratoryApi, () => id, send);
		game.status(true);
		game.accept(state('AwaitingFirstRoll'), 'White');
		game.rollDice();
		game.frame({ LabCommandApplied: { commandId: 'unrelated', appliedVersion: 8 } });
		game.accept(state('AwaitingSecondRoll', { version: 8 }), 'White');
		expect(send).toHaveBeenCalledTimes(1);
		id = 'c12b3456-7890-4abc-def0-1234567890ab';
		const first = send.mock.calls[0][0] as CommandFrame;
		game.frame({ LabCommandApplied: { commandId: first.LabCommand.commandId, appliedVersion: 8 } });
		expect(game.rollingDice).toBe(false);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it.each([1, 2])('clears the roll intent when command %i cannot be sent', (failed) => {
		const { game, send } = setup(state('AwaitingFirstRoll'));
		if (failed === 1) send.mockReturnValueOnce(false);
		else send.mockReturnValueOnce(true).mockReturnValueOnce(false);
		game.rollDice();
		if (failed === 2) {
			const first = send.mock.calls[0][0] as CommandFrame;
			game.frame({
				LabCommandApplied: { commandId: first.LabCommand.commandId, appliedVersion: 8 },
			});
			game.accept(state('AwaitingSecondRoll', { version: 8 }), 'White');
		}
		expect(send).toHaveBeenCalledTimes(failed);
		expect(game.pending).toBe(false);
		expect(game.rollingDice).toBe(false);
	});

	it.each(['rejection', 'resync', 'reset'])('cancels the roll intent on %s', (event) => {
		const { game, send } = setup(state('AwaitingFirstRoll'));
		game.rollDice();
		const first = send.mock.calls[0][0] as CommandFrame;
		if (event === 'rejection')
			game.frame({ LabRejected: { commandId: first.LabCommand.commandId } });
		else if (event === 'resync') game.status(true, true);
		else game.reset();
		game.accept(state('AwaitingSecondRoll', { version: 8 }), 'White');
		game.frame({ LabCommandApplied: { commandId: first.LabCommand.commandId, appliedVersion: 8 } });
		expect(game.rollingDice).toBe(false);
		expect(send).toHaveBeenCalledTimes(1);
	});

	it('unlocks a declined draw only after the authoritative version advances', () => {
		const current = state('AwaitingFirstRoll', { drawOffer: { pending: true } });
		const { game, send } = setup(current);
		game.respondDraw(false);
		expect(send).toHaveBeenCalledExactlyOnceWith({ RespondDraw: { accept: false } });
		expect(game.pending).toBe(true);
		game.frame({ DrawOfferArmed: { armed: false } });
		expect(game.pending).toBe(true);
		game.accept({ ...current, version: current.version + 1, drawOffer: null }, 'White');
		expect(game.pending).toBe(false);
		game.rollFirst();
		expect(send).toHaveBeenCalledTimes(2);
	});
	it('gates commands by stage, active seat, and connection status', () => {
		const wrongSeat = setup(state('AwaitingFirstRoll', { activeSeat: 'Black' }));
		wrongSeat.game.rollFirst();
		expect(wrongSeat.send).not.toHaveBeenCalled();

		const wrongStage = setup(state('AwaitingSecondRoll'));
		wrongStage.game.rollFirst();
		expect(wrongStage.send).not.toHaveBeenCalled();
		wrongStage.game.rollSecond();
		expect(wrongStage.send).toHaveBeenCalledTimes(1);

		const disconnected = setup(state('AwaitingFirstRoll'));
		disconnected.game.status(false);
		disconnected.game.rollFirst();
		expect(disconnected.game.canAct).toBe(false);
		expect(disconnected.send).not.toHaveBeenCalled();
	});

	it('coalesces duplicate roll clicks into one versioned UUID command', () => {
		vi.stubGlobal('crypto', { randomUUID: vi.fn(() => commandId) });
		const { game, send } = setup(state('AwaitingFirstRoll'));
		game.rollFirst();
		game.rollFirst();
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith({
			LabCommand: {
				commandId,
				expectedVersion: 7,
				action: { RollFirst: {} },
			},
		});
		expect(game.pending).toBe(true);
	});

	it.each([0, 1] as const)(
		'sends pair %i immediately and ignores further choices while pending',
		(index) => {
			vi.stubGlobal('crypto', { randomUUID: vi.fn(() => commandId) });
			const initial = state('AwaitingPairChoice');
			const { game, send } = setup(initial);
			expect(send).not.toHaveBeenCalled();
			game.choosePair(index);
			game.choosePair(index === 0 ? 1 : 0);
			game.choosePair(index);
			expect(send).toHaveBeenCalledExactlyOnceWith({
				LabCommand: { commandId, expectedVersion: 7, action: { ChoosePair: { pairIndex: index } } },
			});
			expect(game.pending).toBe(true);
			expect(game.state?.lab.turn).toEqual(initial.lab.turn);
			expect(game.state?.lab.turn.selectedPairIndex).toBeNull();
			expect(game.canMove).toBe(false);
		},
	);

	it.each(['receipt first', 'state first'])(
		'waits for the authoritative chosen pair and matching receipt (%s)',
		(order) => {
			const { game, send } = setup(state('AwaitingPairChoice'));
			game.choosePair(0);
			const first = send.mock.calls[0][0] as CommandFrame;
			const receipt = {
				LabCommandApplied: { commandId: first.LabCommand.commandId, appliedVersion: 8 },
			};
			const accepted = state('PlayingSelectedPair', { version: 8 });
			if (order === 'receipt first') game.frame(receipt);
			else game.accept(accepted, 'White');
			expect(game.pending).toBe(true);
			game.choosePair(1);
			expect(send).toHaveBeenCalledTimes(1);
			if (order === 'receipt first') game.accept(accepted, 'White');
			else game.frame(receipt);
			expect(game.pending).toBe(false);
			expect(game.state?.lab.turn.selectedPairIndex).toBe(0);
			expect(game.canMove).toBe(true);
		},
	);

	it.each(['wrong stage', 'wrong seat', 'disconnected', 'ended', 'invalid index'])(
		'ignores an immediate pair choice for %s',
		(condition) => {
			const current = state(
				condition === 'wrong stage' ? 'AwaitingFirstRoll' : 'AwaitingPairChoice',
			);
			if (condition === 'wrong seat') current.activeSeat = 'Black';
			if (condition === 'ended')
				current.status = {
					Ended: { over: { result: { Win: { side: 'Black' } }, termination: 'Resign' } },
				};
			const { game, send } = setup(current);
			if (condition === 'disconnected') game.status(false);
			game.choosePair(condition === 'invalid index' ? (2 as PairIndex) : 1);
			expect(send).not.toHaveBeenCalled();
			expect(game.pending).toBe(false);
		},
	);

	it('allows an explicit retry after a pair command cannot be sent without locking a choice locally', () => {
		const { game, send } = setup(state('AwaitingPairChoice'));
		send.mockReturnValueOnce(false);
		game.choosePair(1);
		expect(game.pending).toBe(false);
		expect(game.state?.lab.turn.selectedPairIndex).toBeNull();
		game.choosePair(0);
		expect(send).toHaveBeenCalledTimes(2);
		const [first, second] = send.mock.calls.map(([frame]) => frame as CommandFrame);
		expect(second.LabCommand.commandId).not.toBe(first.LabCommand.commandId);
		expect(second.LabCommand).toMatchObject({
			expectedVersion: 7,
			action: { ChoosePair: { pairIndex: 0 } },
		});
		expect(game.pending).toBe(true);
	});

	it('does not replay or select a pair when reconnect restores an unconfirmed choice', () => {
		const current = state('AwaitingPairChoice');
		const { game, send } = setup(current);
		game.choosePair(1);
		const first = send.mock.calls[0][0] as CommandFrame;
		game.status(false);
		game.accept(current, 'White');
		game.status(true, true);
		expect(game.pending).toBe(false);
		expect(game.state?.lab.turn.selectedPairIndex).toBeNull();
		expect(send).toHaveBeenCalledTimes(1);
		game.choosePair(0);
		const second = send.mock.calls[1][0] as CommandFrame;
		expect(second.LabCommand.commandId).not.toBe(first.LabCommand.commandId);
		expect(second.LabCommand.action).toEqual({ ChoosePair: { pairIndex: 0 } });
	});

	it('keeps equal offers addressable by index and allows choosing a pair with no legal move', () => {
		const choice = state('AwaitingPairChoice', {
			lab: {
				...state('AwaitingPairChoice').lab,
				turn: {
					phase: 'AwaitingPairChoice',
					offers: [
						[6, 6],
						[6, 6],
					],
					selectedPairIndex: null,
				},
			},
		});
		const { game, send } = setup(choice);
		expect(game.state?.lab.turn.offers).toEqual([
			[6, 6],
			[6, 6],
		]);
		expect(game.offerPlayable(0)).toBe(false);
		expect(game.offerPlayable(1)).toBe(false);
		game.choosePair(1);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0][0]).toMatchObject({
			LabCommand: { action: { ChoosePair: { pairIndex: 1 } } },
		});
	});

	it('waits for both the receipt and an applied-version snapshot before unlocking', () => {
		vi.stubGlobal('crypto', { randomUUID: vi.fn(() => commandId) });
		const { game } = setup(state('AwaitingFirstRoll'));
		game.rollFirst();
		game.frame({ LabCommandApplied: { commandId, appliedVersion: 9 } });
		expect(game.pending).toBe(true);
		game.accept(state('AwaitingSecondRoll', { version: 8 }), 'White');
		expect(game.pending).toBe(true);
		game.accept(state('AwaitingSecondRoll', { version: 9 }), 'White');
		expect(game.pending).toBe(false);
	});

	it('clears a rejected draft and does not retry its submitted turn', () => {
		vi.stubGlobal('crypto', { randomUUID: vi.fn(() => commandId) });
		const dfen = `${START} N`;
		const { game, send } = setup(
			state('PlayingSelectedPair', { dfen, legalMoves: { b1c3: {} } as MoveTree }),
		);
		game.move('b1c3');
		expect(game.complete).toBe(true);
		expect(send).toHaveBeenCalledTimes(1);
		game.frame({ LabRejected: { commandId, code: 'StaleVersion' } });
		expect(game.pending).toBe(false);
		expect(game.draft).toEqual([]);
		game.accept(state('PlayingSelectedPair', { dfen, legalMoves: { b1c3: {} } }), 'White');
		expect(send).toHaveBeenCalledTimes(1);
	});

	it('disables a disconnected game and drops its draft on resync without rerolling', () => {
		const { game, send } = setup(
			state('PlayingSelectedPair', {
				dfen: `${START} NN`,
				legalMoves: { b1c3: { g1f3: {} } } as MoveTree,
			}),
		);
		game.move('b1c3');
		game.status(false);
		expect(game.canAct).toBe(false);
		expect(game.draft).toEqual(['b1c3']);
		game.status(true, true);
		expect(game.draft).toEqual([]);
		game.rollFirst();
		expect(send).not.toHaveBeenCalled();
	});

	it('ignores stale state versions without discarding the current draft', () => {
		const current = state('PlayingSelectedPair', {
			dfen: `${START} N`,
			legalMoves: { b1c3: {} } as MoveTree,
		});
		const { game } = setup(current);
		game.move('b1c3');
		game.accept(state('AwaitingFirstRoll', { version: 6 }), 'Black');
		expect(game.state?.version).toBe(7);
		expect(game.seat).toBe('White');
		expect(game.draft).toEqual(['b1c3']);
	});

	it('resets for a new room whose authoritative version starts lower', () => {
		const { game, send } = setup(
			state('PlayingSelectedPair', {
				version: 700,
				dfen: `${START} N`,
				legalMoves: { b1c3: {} } as MoveTree,
			}),
		);
		game.move('b1c3');
		game.reset();
		send.mockClear();
		expect(game.state).toBeNull();
		expect(game.draft).toEqual([]);
		expect(game.tree).toBeNull();
		expect(game.connected).toBe(false);
		game.connected = true;
		game.accept(
			state('AwaitingFirstRoll', {
				version: 0,
				dfen: START.replace(' w ', ' b '),
				activeSeat: 'Black',
			}),
			'Black',
		);
		game.rollFirst();
		expect(game.state?.version).toBe(0);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0][0]).toMatchObject({
			LabCommand: { expectedVersion: 0, action: { RollFirst: {} } },
		});
	});

	it('uses the real rules tree to castle with the king die and move the rook', () => {
		const castleFen = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
		const dfen = `${castleFen} KR`;
		const tree = treeFor(dfen);
		expect(tree).toHaveProperty('e1g1');
		const { game, send } = setup(state('PlayingSelectedPair', { dfen, legalMoves: tree }));
		game.move('e1g1');
		expect(game.complete).toBe(true);
		expect(game.boardDfen.split(' ')[0]).toContain('R4RK1');
		expect(game.remainingDice).toEqual([]);
		expect(send).toHaveBeenCalledExactlyOnceWith({
			LabCommand: {
				commandId: expect.any(String),
				expectedVersion: 7,
				action: { SubmitTurn: { moves: ['e1g1'] } },
			},
		});
	});

	it('requires explicit promotion and preserves a king capture without a promotion suffix', () => {
		const promotionDfen = '4k3/P7/8/8/8/8/8/4K3 w - - 0 1 P';
		const promotionTree = treeFor(promotionDfen);
		expect(promotionTree).toHaveProperty('a7a8q');
		const promotion = setup(
			state('PlayingSelectedPair', { dfen: promotionDfen, legalMoves: promotionTree }),
		);
		promotion.game.move('a7a8');
		expect(promotion.game.draft).toEqual([]);
		expect(promotion.send).not.toHaveBeenCalled();
		promotion.game.move('a7a8q');
		expect(promotion.game.boardDfen.split(' ')[0]).toMatch(/^Q/);
		expect(promotion.send).toHaveBeenCalledExactlyOnceWith({
			LabCommand: {
				commandId: expect.any(String),
				expectedVersion: 7,
				action: { SubmitTurn: { moves: ['a7a8q'] } },
			},
		});

		const captureDfen = 'k7/8/8/8/8/8/8/Q3K3 w - - 0 1 Q';
		const captureTree = treeFor(captureDfen);
		expect(captureTree).toHaveProperty('a1a8');
		expect(captureTree).not.toHaveProperty('a1a8q');
		const capture = setup(
			state('PlayingSelectedPair', { dfen: captureDfen, legalMoves: captureTree }),
		);
		capture.game.move('a1a8');
		expect(capture.game.draft).toEqual(['a1a8']);
		expect(capture.game.draft[0]).toHaveLength(4);
		expect(capture.send).toHaveBeenCalledExactlyOnceWith({
			LabCommand: {
				commandId: expect.any(String),
				expectedVersion: 7,
				action: { SubmitTurn: { moves: ['a1a8'] } },
			},
		});
	});

	it('automatically submits exactly once after the last legal continuation', () => {
		const dfen = `${START} NN`;
		const tree: MoveTree = { b1c3: { g1f3: {} } };
		const { game, send } = setup(state('PlayingSelectedPair', { dfen, legalMoves: tree }));
		game.move('b1c3');
		expect(game.complete).toBe(false);
		expect(send).not.toHaveBeenCalled();
		game.move('g1f3');
		expect(game.complete).toBe(true);
		expect(game.pending).toBe(true);
		expect(game.canMove).toBe(false);
		game.move('g1f3');
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0][0]).toMatchObject({
			LabCommand: { expectedVersion: 7, action: { SubmitTurn: { moves: ['b1c3', 'g1f3'] } } },
		});
	});

	it('submits a one-move leaf even when an unusable die remains', () => {
		const dfen = `${START} NB`;
		const { game, send } = setup(state('PlayingSelectedPair', { dfen, legalMoves: treeFor(dfen) }));
		game.move('b1c3');
		expect(game.remainingDice).toEqual([3]);
		expect(game.complete).toBe(true);
		expect(send).toHaveBeenCalledExactlyOnceWith({
			LabCommand: {
				commandId: expect.any(String),
				expectedVersion: 7,
				action: { SubmitTurn: { moves: ['b1c3'] } },
			},
		});
	});

	it('restores a playable accepted board when a complete turn cannot be sent', () => {
		const dfen = `${START} N`;
		const { game, send } = setup(state('PlayingSelectedPair', { dfen, legalMoves: { b1c3: {} } }));
		send.mockReturnValueOnce(false);
		game.move('b1c3');
		expect(game.pending).toBe(false);
		expect(game.draft).toEqual([]);
		expect(game.boardDfen).toBe(dfen);
		expect(game.moves).toContain('b1c3');
		expect(game.error).toContain('not sent');
		game.status(false);
		game.status(true, true);
		expect(send).toHaveBeenCalledTimes(1);
		game.move('b1c3');
		expect(send).toHaveBeenCalledTimes(2);
		const first = send.mock.calls[0][0] as CommandFrame;
		const retry = send.mock.calls[1][0] as CommandFrame;
		expect(retry.LabCommand.commandId).not.toBe(first.LabCommand.commandId);
	});

	it.each(['receipt first', 'state first'])(
		'settles an automatic turn without repeating it (%s)',
		(order) => {
			const { game, send } = setup(
				state('PlayingSelectedPair', { dfen: `${START} N`, legalMoves: { b1c3: {} } }),
			);
			game.move('b1c3');
			const command = send.mock.calls[0][0] as CommandFrame;
			const receipt = {
				LabCommandApplied: { commandId: command.LabCommand.commandId, appliedVersion: 8 },
			};
			const next = state('AwaitingFirstRoll', { version: 8, activeSeat: 'Black' });
			if (order === 'receipt first') game.frame(receipt);
			else game.accept(next, 'White');
			expect(game.pending).toBe(true);
			if (order === 'receipt first') game.accept(next, 'White');
			else game.frame(receipt);
			expect(game.pending).toBe(false);
			game.frame(receipt);
			game.status(false);
			game.status(true, true);
			expect(send).toHaveBeenCalledTimes(1);
		},
	);

	it('keeps the clock running during second roll, pair choice, and disconnect, but pauses while waiting', async () => {
		vi.useFakeTimers();
		for (const phase of [
			'AwaitingSecondRoll',
			'AwaitingPairChoice',
			'PlayingSelectedPair',
		] as const) {
			const { game } = setup(state(phase));
			const before = game.clock('White');
			await vi.advanceTimersByTimeAsync(1100);
			expect(game.clock('White')).not.toBe(before);
			game.status(false);
			const disconnected = game.clock('White');
			await vi.advanceTimersByTimeAsync(1100);
			expect(game.clock('White')).not.toBe(disconnected);
		}
		const waiting = setup(state('AwaitingPlayers'));
		const before = waiting.game.clock('White');
		await vi.advanceTimersByTimeAsync(1500);
		expect(waiting.game.clock('White')).toBe(before);
	});

	it('fences late legal-move fetches against a newer authoritative snapshot', async () => {
		let finish!: (value: {
			version: number;
			dfen: string;
			dicePending: boolean;
			legalMoves: MoveTree;
		}) => void;
		const moves = vi.fn(
			() =>
				new Promise<{
					version: number;
					dfen: string;
					dicePending: boolean;
					legalMoves: MoveTree;
				}>((resolve) => {
					finish = resolve;
				}),
		);
		const api = { moves } as unknown as LaboratoryApi;
		const oldState = state('PlayingSelectedPair', {
			dfen: `${START} N`,
			legalMoves: null,
		});
		const game = new LaboratoryGame(
			api,
			() => gameId,
			vi.fn(() => true),
		);
		game.accept(oldState, 'White');
		const freshTree: MoveTree = { g1f3: {} };
		game.accept(
			state('PlayingSelectedPair', {
				version: 8,
				dfen: `${START} B`,
				legalMoves: { f1c4: {} } as MoveTree,
			}),
			'White',
		);
		finish({ version: 7, dfen: oldState.dfen, dicePending: true, legalMoves: freshTree });
		await Promise.resolve();
		await Promise.resolve();
		expect(moves).toHaveBeenCalledTimes(1);
		expect(game.tree).toEqual({ f1c4: {} });
	});

	it('rejects a move-tree response whose DFEN does not match its version', async () => {
		let finish!: (value: {
			version: number;
			dfen: string;
			dicePending: boolean;
			legalMoves: MoveTree;
		}) => void;
		const moves = vi.fn(
			() =>
				new Promise<{
					version: number;
					dfen: string;
					dicePending: boolean;
					legalMoves: MoveTree;
				}>((resolve) => {
					finish = resolve;
				}),
		);
		const api = { moves } as unknown as LaboratoryApi;
		const current = state('PlayingSelectedPair', {
			dfen: `${START} N`,
			legalMoves: null,
		});
		const game = new LaboratoryGame(
			api,
			() => gameId,
			vi.fn(() => true),
		);
		game.accept(current, 'White');
		finish({
			version: current.version,
			dfen: `${START} B`,
			dicePending: true,
			legalMoves: { f1c4: {} },
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(moves).toHaveBeenCalledTimes(1);
		expect(game.tree).toBeNull();
	});
});

describe('Hunter turn presentation', () => {
	function play(first: DicePair, second: DicePair, moves: string[], hunter = true) {
		vi.useFakeTimers();
		const before = choice(first, second);
		const { game, send } = setup(before);
		game.accept(before, 'Black');
		const rolled = START + ' ' + second.map((die) => 'PNBRQK'[die - 1]).join('');
		const dfen = Engine.applyTurn(rolled, moves, { rollPolicy: 'choice-2x2d6' });
		if (!dfen) throw new Error('Invalid Hunter fixture');
		const after = state('AwaitingFirstRoll', {
			activeSeat: 'Black',
			version: before.version + 1,
			dfen,
			dicePending: false,
		});
		game.frame(
			{ TurnPlayed: { v: after.version, seat: 'White', moves, fenAfter: after.dfen } },
			hunter,
		);
		game.accept(after, 'Black');
		return { game, after, send };
	}

	it('shows the chosen branch then each move for a second while blocking early rolls', () => {
		const { game, after, send } = play([1, 5], [1, 3], ['e2e4', 'f1e2']);
		expect(game.hunterStep).toMatchObject({ pair: 1, dfen: START, moves: [] });
		expect(game.state?.dfen).toBe(after.dfen);
		vi.advanceTimersByTime(1000);
		expect(game.hunterStep?.moves).toEqual(['e2e4']);
		expect(game.hunterStep?.dfen.split(' ')[0]).toBe(
			'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR',
		);
		game.accept(after, 'Black');
		vi.advanceTimersByTime(1000);
		expect(game.hunterStep).toMatchObject({ dfen: after.dfen, moves: ['e2e4', 'f1e2'] });
		game.rollDice();
		expect(send).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1000);
		expect(game.hunterStep).toBeNull();
		expect(game.canAct).toBe(true);
	});

	it('matches the complete short path over a longer continuation and cancels on reset', () => {
		const { game } = play([2, 4], [2, 3], ['g1f3']);
		expect(game.hunterStep?.pair).toBe(1);
		game.reset();
		vi.runAllTimers();
		expect(game.hunterStep).toBeNull();
	});

	it('holds the blocked offer for 1.5 seconds and never delays a friend', () => {
		const { game } = play([1, 1], [3, 4], []);
		expect(game.hunterStep).toMatchObject({ pair: 1, pass: true });
		vi.advanceTimersByTime(1499);
		expect(game.canAct).toBe(false);
		vi.advanceTimersByTime(1);
		expect(game.canAct).toBe(true);
		const friend = play([1, 1], [3, 4], [], false);
		expect(friend.game.hunterStep).toBeNull();
		expect(friend.game.canAct).toBe(true);
	});
});
