import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { DiceChess } from '@fortemate/dicechess-engine';
import { dependencies } from '../package.json';
import {
	isRecord,
	LAB_VARIANT,
	validTimeControl,
	type LaboratoryGameState,
} from '../src/lib/laboratory/api';
import {
	pairDfen,
	type Action,
	type CommandFrame,
	type DicePair,
	type ErrorCode,
	type PairIndex,
	type PublicTurn,
	type TurnSubmission,
} from '../src/lib/laboratory/protocol';
import type { LaboratoryTranscriptTurn } from '../src/lib/laboratory/records';
import type {
	Seat,
	TimeControl,
	Termination,
	GameStatusWire,
	Clocks,
} from '../src/lib/live/liveTypes';
import { offers, algorithm } from './dice.ts';

export const initialDfen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
export const variant = LAB_VARIANT;
export const provenance = {
	rulesVersion: dependencies['@fortemate/dicechess-engine'],
	diceAlgorithm: algorithm,
} as const;
export const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const seats: Seat[] = ['White', 'Black'];
export const opposite = (seat: Seat) => (seat === 'White' ? 'Black' : 'White');
const side = (seat: Seat) => (seat === 'White' ? 'white' : 'black');
const options = { rollPolicy: 'choice-2x2d6' } as const;
const idle = 120_000;
export type Command = CommandFrame['LabCommand'];
export interface Game {
	provenance: typeof provenance;
	timeControl: TimeControl;
	tokens: Record<Seat, string>;
	serverSeed: string;
	seeds: Partial<Record<Seat, string>>;
	commit: string;
	version: number;
	ply: number;
	active: Seat;
	status: GameStatusWire;
	dfen: string;
	turn: PublicTurn;
	hidden?: [DicePair, DicePair];
	clocks: Clocks | null;
	absentUntil: Partial<Record<Seat, number>>;
	deadline: number;
	expires: number;
	armed: Record<Seat, boolean>;
	lastOffer?: Seat;
	pending: boolean;
}
export function exact(x: unknown, ...keys: string[]): x is Record<string, unknown> {
	return (
		isRecord(x) && Object.keys(x).length === keys.length && keys.every((k) => Object.hasOwn(x, k))
	);
}
export function creation(body: unknown) {
	if (
		!isRecord(body) ||
		!exact(body.variant, 'id', 'revision') ||
		body.variant.id !== variant.id ||
		body.variant.revision !== 1 ||
		body.labProtocolVersion !== 1 ||
		(body.rated !== undefined && body.rated !== false) ||
		!validTimeControl(body.timeControl)
	)
		return;
	if (
		Object.keys(body).some(
			(k) =>
				!['white', 'black', 'rated', 'variant', 'labProtocolVersion', 'timeControl'].includes(k),
		)
	)
		return;
	for (const id of [body.white, body.black]) if (typeof id !== 'string' || !uuid.test(id)) return;
	const control = body.timeControl;
	if (
		'Fischer' in control &&
		(!exact(control.Fischer, 'initialSeconds', 'incrementSeconds') ||
			control.Fischer.incrementSeconds > 86400)
	)
		return;
	if ('PerMove' in control && !exact(control.PerMove, 'secondsPerMove')) return;
	if ('SuddenDeath' in control && !exact(control.SuddenDeath, 'initialSeconds')) return;
	return control;
}
export function newGame(timeControl: TimeControl, now: number): Game {
	const initial =
		'PerMove' in timeControl
			? timeControl.PerMove.secondsPerMove
			: 'Fischer' in timeControl
				? timeControl.Fischer.initialSeconds
				: 'SuddenDeath' in timeControl
					? timeControl.SuddenDeath.initialSeconds
					: 0;
	const seed = randomBytes(32);
	return {
		provenance,
		timeControl,
		tokens: { White: randomBytes(32).toString('hex'), Black: randomBytes(32).toString('hex') },
		serverSeed: seed.toString('hex'),
		commit: createHash('sha256').update(seed).digest('hex'),
		seeds: {},
		version: 0,
		ply: 0,
		active: 'White',
		status: { Active: {} },
		dfen: initialDfen,
		turn: { phase: 'AwaitingPlayers', offers: [], selectedPairIndex: null },
		clocks: initial ? { white: initial * 1000, black: initial * 1000 } : null,
		absentUntil: {},
		deadline: now + 300000,
		expires: now + 30 * 86400000,
		armed: { White: false, Black: false },
		pending: false,
	};
}
export function identify(g: Game, token: unknown) {
	if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return;
	return seats.find((s) => timingSafeEqual(Buffer.from(g.tokens[s]), Buffer.from(token)));
}
export function startTurn(g: Game, now: number) {
	g.turn = { phase: 'AwaitingFirstRoll', offers: [], selectedPairIndex: null };
	g.hidden = offers(g.serverSeed, g.seeds.White!, g.seeds.Black!, g.ply);
	g.deadline = now + (g.clocks?.[side(g.active)] ?? idle);
}
function reading(g: Game, now: number) {
	if (!g.clocks) return null;
	const clocks = { ...g.clocks };
	if (g.turn.phase !== 'AwaitingPlayers' && g.turn.phase !== 'Ended')
		clocks[side(g.active)] = Math.min(clocks[side(g.active)], Math.max(0, g.deadline - now));
	return clocks;
}
export function end(g: Game, now: number, termination: Termination, winner?: Seat) {
	g.clocks = reading(g, now);
	g.status = {
		Ended: { over: { result: winner ? { Win: { side: winner } } : { Draw: {} }, termination } },
	};
	g.turn = { ...g.turn, phase: 'Ended' };
	g.pending = false;
	g.absentUntil = {};
	g.deadline = g.expires;
	delete g.hidden;
}
export function state(g: Game, now: number): LaboratoryGameState {
	const dicePending = g.turn.phase === 'PlayingSelectedPair';
	const tree = (pair: DicePair) =>
		DiceChess.getLegalTurnTree(pairDfen(g.dfen, pair, g.active === 'Black'), options);
	const lab: LaboratoryGameState['lab'] = {
		variant,
		protocolVersion: 1,
		provenance: g.provenance,
		turn: g.turn,
	};
	if (g.turn.phase === 'AwaitingPairChoice') {
		const [first, second] = g.turn.offers;
		lab.offerTrees = [tree(first), tree(second)];
	}
	return {
		version: g.version,
		dfen: g.dfen,
		activeSeat: g.active,
		dicePending,
		legalMoves: dicePending ? DiceChess.getLegalTurnTree(g.dfen, options) : null,
		lab,
		status: g.status,
		timeControl: g.timeControl,
		clocks: reading(g, now),
		commit: g.commit,
		rated: false,
		ratingDomain: 'casual',
		players: { white: { kind: 'Human', name: null }, black: { kind: 'Human', name: null } },
		drawOffer: g.pending ? { pending: true } : null,
		mayOfferDraw: !g.pending && g.lastOffer !== g.active,
		mayOfferDrawBy: {
			white: !g.pending && g.lastOffer !== 'White',
			black: !g.pending && g.lastOffer !== 'Black',
		},
	};
}
export function parseCommand(body: unknown): Command | ErrorCode {
	if (!exact(body, 'commandId', 'expectedVersion', 'action')) return 'InvalidCommand';
	const { commandId, expectedVersion, action } = body;
	if (
		typeof commandId !== 'string' ||
		!/^[\w-]{1,64}$/.test(commandId) ||
		typeof expectedVersion !== 'number' ||
		!Number.isSafeInteger(expectedVersion) ||
		expectedVersion < 0
	)
		return 'InvalidCommand';
	let parsed: Action;
	if (exact(action, 'RollFirst') && exact(action.RollFirst)) parsed = { RollFirst: {} };
	else if (exact(action, 'RollSecond') && exact(action.RollSecond)) parsed = { RollSecond: {} };
	else if (exact(action, 'ChoosePair') && exact(action.ChoosePair, 'pairIndex')) {
		const pairIndex = action.ChoosePair.pairIndex;
		if (pairIndex !== 0 && pairIndex !== 1) return 'InvalidPairIndex';
		parsed = { ChoosePair: { pairIndex } };
	} else if (exact(action, 'SubmitTurn') || exact(action, 'SubmitChoiceTurn')) {
		const choice = 'SubmitChoiceTurn' in action;
		const payload = choice ? action.SubmitChoiceTurn : action.SubmitTurn;
		if (!isRecord(payload)) return 'InvalidCommand';
		const { moves, offerDraw = false, pairIndex } = payload;
		if (
			!Array.isArray(moves) ||
			moves.length < 1 ||
			moves.length > 2 ||
			!moves.every((m) => typeof m === 'string' && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(m)) ||
			typeof offerDraw !== 'boolean' ||
			Object.keys(payload).some(
				(k) => k !== 'moves' && k !== 'offerDraw' && !(choice && k === 'pairIndex'),
			)
		)
			return 'InvalidCommand';
		const submission: TurnSubmission = {
			moves: moves.length === 1 ? [moves[0]] : [moves[0], moves[1]],
			offerDraw,
		};
		if (choice) {
			if (pairIndex !== 0 && pairIndex !== 1) return 'InvalidPairIndex';
			parsed = { SubmitChoiceTurn: { pairIndex, ...submission } };
		} else parsed = { SubmitTurn: submission };
	} else return 'InvalidCommand';
	return { commandId, expectedVersion, action: parsed };
}

// Work on a private copy. The room commits the resulting state, history and receipt together.
export function play(
	g: Game,
	seat: Seat,
	c: Command,
	now: number,
): ErrorCode | LaboratoryTranscriptTurn | undefined {
	const { turn, active } = g;
	if (turn.phase === 'Ended') return 'GameEnded';
	if (c.expectedVersion !== g.version) return 'StaleVersion';
	if (turn.phase === 'AwaitingPlayers') return 'NotReady';
	if (active !== seat) return 'WrongSeat';
	if (g.pending) return 'WrongStage';
	const a = c.action;
	if ('RollFirst' in a && turn.phase === 'AwaitingFirstRoll' && g.hidden) {
		g.turn = { phase: 'AwaitingSecondRoll', offers: [g.hidden[0]], selectedPairIndex: null };
	} else if ('RollSecond' in a && turn.phase === 'AwaitingSecondRoll' && g.hidden) {
		g.turn = { phase: 'AwaitingPairChoice', offers: g.hidden, selectedPairIndex: null };
	} else if ('ChoosePair' in a && turn.phase === 'AwaitingPairChoice') {
		const selectedPairIndex = a.ChoosePair.pairIndex;
		g.dfen = pairDfen(g.dfen, turn.offers[selectedPairIndex], seat === 'Black');
		g.turn = { phase: 'PlayingSelectedPair', offers: turn.offers, selectedPairIndex };
		if (!Object.keys(DiceChess.getLegalTurnTree(g.dfen, options)).length)
			return complete(g, [], false, now);
	} else if ('SubmitChoiceTurn' in a && turn.phase === 'AwaitingPairChoice') {
		const { pairIndex, moves, offerDraw } = a.SubmitChoiceTurn;
		return complete(g, moves, !!offerDraw, now, pairIndex);
	} else if ('SubmitTurn' in a && turn.phase === 'PlayingSelectedPair') {
		return complete(g, a.SubmitTurn.moves, !!a.SubmitTurn.offerDraw, now);
	} else return 'WrongStage';
	if (!g.clocks) g.deadline = now + idle;
}
function updateClockAfterTurn(g: Game, seat: Seat, now: number) {
	g.clocks = reading(g, now);
	if (g.clocks) {
		const tc = g.timeControl;
		if ('Fischer' in tc) g.clocks[side(seat)] += 1000 * tc.Fischer.incrementSeconds;
		if ('PerMove' in tc) g.clocks[side(seat)] = 1000 * tc.PerMove.secondsPerMove;
	}
}
function complete(
	g: Game,
	moves: readonly string[],
	draw: boolean,
	now: number,
	choice?: PairIndex,
): LaboratoryTranscriptTurn | ErrorCode {
	if (g.turn.phase !== 'PlayingSelectedPair' && g.turn.phase !== 'AwaitingPairChoice')
		return 'WrongStage';
	const { offers } = g.turn;
	const selectedPairIndex = g.turn.selectedPairIndex ?? choice;
	if (selectedPairIndex === undefined) return 'WrongStage';
	// Validate against one whole offer before changing any part of the room.
	const position =
		g.turn.phase === 'PlayingSelectedPair'
			? g.dfen
			: pairDfen(g.dfen, offers[selectedPairIndex], g.active === 'Black');
	const fenAfter = DiceChess.applyTurn(position, moves, options);
	if (!fenAfter) return 'InvalidCommand';
	g.turn = { phase: 'PlayingSelectedPair', offers, selectedPairIndex };
	const seat = g.active;
	const record: LaboratoryTranscriptTurn = {
		turnNumber: g.ply++,
		activeColor: seat === 'White' ? 'w' : 'b',
		offers,
		selectedPairIndex,
		dice: offers[selectedPairIndex],
		moves,
		fenAfter,
	};
	g.dfen = fenAfter;
	const [, nextColor, , , halfMoves] = fenAfter.split(' ');
	// Engine.applyTurn leaves the winner on move only on king capture.
	if (nextColor === record.activeColor) {
		end(g, now, 'KingCaptured', seat);
		return record;
	}
	updateClockAfterTurn(g, seat, now);
	if (Number(halfMoves) >= 100 || g.ply >= 5000) {
		end(g, now, 'Draw');
		return record;
	}
	g.pending = (draw || g.armed[seat]) && g.lastOffer !== seat;
	if (g.pending) g.lastOffer = seat;
	g.armed[seat] = false;
	g.active = opposite(seat);
	// Allow the next player to see the previous move or the forced pass.
	startTurn(g, now + (moves.length ? moves.length * 1000 : 1500));
	return record;
}
