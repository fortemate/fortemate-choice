/**
 * A board draft follows the server's prefix trees independently. A completed path selects one
 * whole pair. Older rooms and explicitly locked pairs still use the single-tree protocol.
 * Every laboratory mutation has a fresh id and expected version. Reconnection restores server
 * state without replaying a roll, choice or completed turn. Auto-submit only when no matching
 * branch has a continuation. History presentation never feeds live decisions.
 */
import { SvelteSet } from 'svelte/reactivity';
import { DiceChess } from '@fortemate/dicechess-engine/rules';
import type { ClientCommand, Seat } from '../live/liveTypes';
import type { MoveTree } from '../moveTreeWalker';
import type { LaboratoryApi, LaboratoryGameState } from './api';
import { isRecord, validMoveTree } from './api';
import { DIE_LETTERS, pairDfen, type Action, type CommandFrame, type PairIndex } from './protocol';

export { DIE_LETTERS };
type Branch = { index: PairIndex; moves: string[]; dfen: string };

function afterMove(dfen: string, move: string) {
	return DiceChess.applyMove(dfen, move.slice(0, 2), move.slice(2, 4), move[4]);
}

export function diceIn(dfen: string): number[] {
	return (dfen.split(/\s+/)[6] ?? '')
		.toUpperCase()
		.split('')
		.map((letter) => DIE_LETTERS.indexOf(letter) + 1)
		.filter((die) => die > 0);
}

type Send = (command: CommandFrame | ClientCommand) => boolean;
type RollIntent = { gameId: string; seat: Seat; version: number; first: boolean };

// Presentation only. The room still commits the whole turn in one version.
type HunterTurn = { version: number; moves: string[]; fenAfter: string };
type HunterStep = {
	before: LaboratoryGameState;
	pair: PairIndex;
	dfen: string;
	moves: string[];
	pass: boolean;
};

function hunterSteps(before: LaboratoryGameState, moves: string[], final: string): HunterStep[] {
	const { turn, offerTrees } = before.lab;
	if (turn.phase !== 'AwaitingPairChoice' || !offerTrees) return [];
	// Hunter breaks identical-path ties in offer order. A prefix alone is not a match.
	for (const pair of [0, 1] as const) {
		let node: MoveTree | undefined = offerTrees[pair];
		for (const move of moves) node = node?.[move];
		if (!node || Object.keys(node).length) continue;
		const first = { before, pair, dfen: before.dfen, moves: [], pass: !moves.length };
		const steps: HunterStep[] = [first];
		if (moves.length === 2) {
			const rolled = pairDfen(before.dfen, turn.offers[pair], before.activeSeat === 'Black');
			const middle = afterMove(rolled, moves[0]);
			if (middle) steps.push({ ...first, dfen: middle, moves: [moves[0]] });
		}
		if (moves.length) steps.push({ ...first, dfen: final, moves });
		return steps;
	}
	return [];
}

export class LaboratoryGame {
	state = $state<LaboratoryGameState | null>(null);
	seat = $state<Seat>('White');
	connected = $state(false);
	pending = $state(false);
	error = $state<string | null>(null);
	draft = $state<string[]>([]);
	tree = $state<MoveTree | null>(null);
	drawArmed = $state(false);
	lastPass = $state<string | null>(null);
	hunterStep = $state.raw<HunterStep | null>(null);
	private hunterTurn: HunterTurn | null = null;
	private stepTimer: ReturnType<typeof setTimeout> | undefined;
	private commandId: string | null = null;
	private appliedVersion: number | null = null;
	private observedAt = 0;
	private treeEpoch = 0;
	private simpleVersion: number | null = null;
	private awaitingArm = false;
	private rollIntent = $state<RollIntent | null>(null);

	constructor(
		private readonly api: LaboratoryApi,
		private readonly gameId: () => string | null,
		private readonly send: Send,
	) {}

	get canAct(): boolean {
		return (
			!!this.state &&
			!this.hunterStep &&
			this.connected &&
			!this.pending &&
			!('Ended' in this.state.status) &&
			this.state.activeSeat === this.seat
		);
	}
	get rollingDice(): boolean {
		return this.rollIntent !== null;
	}
	// Keep leaves alongside continuations. A single merged tree would lose the right to stop.
	readonly branches = $derived.by((): Branch[] | null => {
		const state = this.state;
		if (state?.lab.turn.phase !== 'AwaitingPairChoice' || !state.lab.offerTrees) return null;
		const branches: Branch[] = [];
		for (const index of [0, 1] as const) {
			let node: MoveTree | undefined = state.lab.offerTrees[index];
			for (const move of this.draft) node = node?.[move];
			if (!node) continue;
			let dfen = pairDfen(state.dfen, state.lab.turn.offers[index], state.activeSeat === 'Black');
			for (const move of this.draft) dfen = afterMove(dfen, move) ?? dfen;
			branches.push({ index, moves: Object.keys(node), dfen });
		}
		return branches;
	});
	private readonly choiceMoves = $derived([
		...new SvelteSet(this.branches?.flatMap((branch) => branch.moves)),
	]);
	get canMove(): boolean {
		if (!this.canAct || this.state?.drawOffer?.pending) return false;
		if (this.branches) return this.choiceMoves.length > 0;
		return this.state?.lab.turn.phase === 'PlayingSelectedPair' && this.tree !== null;
	}
	get boardDfen(): string {
		if (this.draft.length && this.branches?.length) return this.branches[0].dfen;
		let position = this.state?.dfen ?? '';
		for (const move of this.draft) position = afterMove(position, move) ?? position;
		return position;
	}
	get remainingDice(): number[] {
		return diceIn(this.boardDfen);
	}
	get node(): MoveTree | null {
		let node = this.tree;
		for (const move of this.draft) node = node?.[move] ?? null;
		return node;
	}
	get moves(): string[] {
		if (!this.canMove) return [];
		if (this.branches) return this.choiceMoves;
		return Object.keys(this.node ?? {});
	}
	get finishedBranch() {
		// Identical paths have identical board effects. Use the first index for the transcript.
		return this.draft.length ? this.branches?.find((branch) => !branch.moves.length) : undefined;
	}
	get canFinish(): boolean {
		return this.canMove && this.finishedBranch !== undefined;
	}
	get complete(): boolean {
		if (this.branches) return !!this.finishedBranch && !this.choiceMoves.length;
		return this.draft.length > 0 && this.node !== null && Object.keys(this.node).length === 0;
	}

	accept(state: LaboratoryGameState, seat: Seat): void {
		if (this.state && state.version < this.state.version) return;
		const changed =
			seat !== this.seat ||
			state.version !== this.state?.version ||
			state.dfen !== this.state?.dfen;
		if (changed) {
			this.presentHunter(state, seat);
			this.treeEpoch += 1;
			this.draft = [];
			this.tree = validMoveTree(state.legalMoves) ? state.legalMoves : null;
		}
		this.state = state;
		this.seat = seat;
		this.observedAt = performance.now();
		if (this.rollIntent && !this.matchesRoll(state, seat, this.rollIntent)) this.rollIntent = null;
		if (this.appliedVersion !== null && state.version >= this.appliedVersion)
			this.completePending();
		if (this.simpleVersion !== null && state.version > this.simpleVersion) this.clearPending();
		if ('Ended' in state.status) {
			this.clearPending();
			this.connected = false;
		}
		if (changed && state.lab.turn.phase === 'PlayingSelectedPair' && this.tree === null)
			void this.loadTree();
	}

	private stopPlayback(): void {
		clearTimeout(this.stepTimer);
		this.hunterStep = null;
		this.hunterTurn = null;
	}

	private presentHunter(next: LaboratoryGameState, seat: Seat): void {
		const played = this.hunterTurn;
		this.stopPlayback();
		const before = this.state;
		if (
			!played ||
			!before ||
			seat !== this.seat ||
			played.version !== next.version ||
			played.fenAfter !== next.dfen ||
			before.commit !== next.commit
		)
			return;

		const steps = hunterSteps(before, played.moves, next.dfen);
		const advance = () => {
			const step = steps.shift();
			this.hunterStep = step ?? null;
			if (step) this.stepTimer = setTimeout(advance, step.pass ? 1500 : 1000);
		};
		advance();
	}

	private async loadTree(): Promise<void> {
		const state = this.state;
		const id = this.gameId();
		if (!state || !id) return;
		const epoch = ++this.treeEpoch;
		try {
			const result = await this.api.moves(id);
			if (epoch !== this.treeEpoch || this.state?.version !== state.version) return;
			if (result.version !== state.version || result.dfen !== state.dfen || !result.dicePending)
				return;
			this.tree = result.legalMoves;
			if (this.tree === null) this.error = 'Legal moves are unavailable. Reconnect to try again.';
		} catch {
			if (epoch === this.treeEpoch)
				this.error = 'Legal moves are unavailable. Reconnect to try again.';
		}
	}

	status(connected: boolean, resynced = false): void {
		this.connected = connected;
		if (!connected) this.rollIntent = null;
		if (resynced) {
			this.stopPlayback();
			this.clearPending();
			this.draft = [];
		}
	}
	private clearPending(): void {
		this.pending = false;
		this.commandId = null;
		this.appliedVersion = null;
		this.simpleVersion = null;
		this.awaitingArm = false;
		this.rollIntent = null;
	}
	private matchesRoll(state: LaboratoryGameState, seat: Seat, intent: RollIntent): boolean {
		const before = intent.first ? 'AwaitingFirstRoll' : 'AwaitingSecondRoll';
		const after = intent.first ? 'AwaitingSecondRoll' : 'AwaitingPairChoice';
		return (
			this.gameId() === intent.gameId &&
			seat === intent.seat &&
			state.activeSeat === intent.seat &&
			!('Ended' in state.status) &&
			((state.version === intent.version && state.lab.turn.phase === before) ||
				(state.version === intent.version + 1 && state.lab.turn.phase === after))
		);
	}
	private completePending(): void {
		const intent = this.rollIntent;
		const appliedVersion = this.appliedVersion;
		this.clearPending();
		// One UI action spans two existing protocol commands. Continue only after both a matching
		// receipt and the exact first-roll state; no command is queued across a reconnect.
		if (
			intent?.first &&
			this.state &&
			appliedVersion === intent.version + 1 &&
			this.state.version === appliedVersion &&
			this.state.lab.turn.phase === 'AwaitingSecondRoll' &&
			this.matchesRoll(this.state, this.seat, intent)
		) {
			this.command({ RollSecond: {} }, { ...intent, version: appliedVersion, first: false });
		}
	}
	frame(frame: unknown, hunter = false): void {
		if (!isRecord(frame)) return;
		this.applyReceipt(frame.LabCommandApplied);
		this.applyRejection(frame);
		if (isRecord(frame.DrawOfferArmed) && typeof frame.DrawOfferArmed.armed === 'boolean') {
			this.drawArmed = frame.DrawOfferArmed.armed;
			if (this.awaitingArm) this.clearPending();
		}
		if (isRecord(frame.TurnPlayed) && Array.isArray(frame.TurnPlayed.moves)) {
			const { moves, v, seat, fenAfter } = frame.TurnPlayed;
			if (
				hunter &&
				this.state &&
				seat === this.state.activeSeat &&
				seat !== this.seat &&
				v === this.state.version + 1 &&
				typeof fenAfter === 'string' &&
				moves.length <= 2 &&
				moves.every((m) => typeof m === 'string' && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(m))
			) {
				this.hunterTurn = { version: v, moves, fenAfter };
			}
			this.lastPass =
				frame.TurnPlayed.moves.length === 0
					? 'The selected pair had no legal moves. Turn passed.'
					: null;
		}
	}
	private applyReceipt(receipt: unknown): void {
		if (
			isRecord(receipt) &&
			receipt.commandId === this.commandId &&
			Number.isSafeInteger(receipt.appliedVersion)
		) {
			this.appliedVersion = Number(receipt.appliedVersion);
			if (this.state && this.state.version >= this.appliedVersion) this.completePending();
		}
	}
	private applyRejection(frame: Record<string, unknown>): void {
		if (isRecord(frame.LabRejected) && frame.LabRejected.commandId === this.commandId) {
			this.clearPending();
			this.draft = [];
			this.error = 'The server rejected this action. The latest position is being restored.';
		}
		if (isRecord(frame.Rejected)) {
			this.clearPending();
			this.error = 'The server rejected this action. Try again from the latest position.';
		}
	}
	clock(seat: Seat): string {
		const state = this.state;
		if (!state?.clocks) return '∞';
		let ms = seat === 'White' ? state.clocks.white : state.clocks.black;
		if (
			!('Ended' in state.status) &&
			state.lab.turn.phase !== 'AwaitingPlayers' &&
			seat === state.activeSeat
		)
			ms -= Math.max(0, performance.now() - this.observedAt);
		const seconds = Math.ceil(Math.max(0, ms) / 1000);
		return `${Math.floor(seconds / 60)
			.toString()
			.padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`;
	}
	offerPlayable(index: PairIndex): boolean | null {
		const pair = this.state?.lab.turn.offers[index];
		if (!pair || !this.state) return null;
		if (this.state.lab.offerTrees) return Object.keys(this.state.lab.offerTrees[index]).length > 0;
		const fen = this.state.dfen.split(/\s+/).slice(0, 6).join(' ');
		try {
			return (
				DiceChess.getLegalUciMoves(pairDfen(fen, pair, this.state.activeSeat === 'Black')).length >
				0
			);
		} catch {
			return null;
		}
	}
	private command(action: Action, rollIntent: RollIntent | null = null): boolean {
		if (!this.canAct || !this.state) return false;
		const commandId = crypto.randomUUID();
		this.pending = true;
		this.commandId = commandId;
		this.rollIntent = rollIntent;
		this.error = null;
		if (!this.send({ LabCommand: { commandId, expectedVersion: this.state.version, action } })) {
			this.clearPending();
			return false;
		}
		return true;
	}
	rollDice(): void {
		const id = this.gameId();
		if (!this.canAct || !this.state || !id) return;
		const phase = this.state.lab.turn.phase;
		if (phase !== 'AwaitingFirstRoll' && phase !== 'AwaitingSecondRoll') return;
		const first = phase === 'AwaitingFirstRoll';
		this.command(first ? { RollFirst: {} } : { RollSecond: {} }, {
			gameId: id,
			seat: this.seat,
			version: this.state.version,
			first,
		});
	}
	rollFirst(): void {
		if (this.state?.lab.turn.phase === 'AwaitingFirstRoll') this.command({ RollFirst: {} });
	}
	rollSecond(): void {
		if (this.state?.lab.turn.phase === 'AwaitingSecondRoll') this.command({ RollSecond: {} });
	}
	choosePair(index: PairIndex): void {
		if (
			this.draft.length ||
			this.state?.lab.turn.phase !== 'AwaitingPairChoice' ||
			(index !== 0 && index !== 1)
		)
			return;
		this.command({ ChoosePair: { pairIndex: index } });
	}
	move(uci: string): void {
		if (!this.moves.includes(uci)) return;
		try {
			const branch = this.branches?.find((candidate) => candidate.moves.includes(uci));
			if (!afterMove(branch?.dfen ?? this.boardDfen, uci)) return;
			this.draft = [...this.draft, uci];
			this.error = null;
		} catch {
			this.error = 'This move could not be displayed. Reconnect to restore the position.';
			return;
		}
		if (this.complete) this.submit();
	}
	undoMove(): void {
		if (this.canMove && this.branches && this.draft.length === 1) this.draft = [];
	}
	finishTurn(): void {
		if (this.canFinish) this.submit();
	}
	private submit(): void {
		if (!this.canAct || !(this.complete || this.canFinish) || this.draft.length > 2) return;
		const moves = this.draft as [string] | [string, string];
		const pairIndex = this.finishedBranch?.index;
		const action: Action =
			pairIndex === undefined
				? { SubmitTurn: { moves } }
				: { SubmitChoiceTurn: { pairIndex, moves } };
		if (!this.command(action)) {
			// A transport refusal means nothing was queued. Restore the accepted position so the
			// player can play again after recovery; never strand a complete draft without controls.
			this.draft = [];
			this.error = 'The turn was not sent. Play it again from the latest position once connected.';
		}
	}
	private simple(command: ClientCommand): void {
		if (!this.connected || this.pending || !this.state || 'Ended' in this.state.status) return;
		this.pending = true;
		this.error = null;
		this.simpleVersion = this.state.version;
		this.awaitingArm = 'ArmDrawOffer' in command;
		if (!this.send(command)) this.clearPending();
	}
	resign(): void {
		this.simple({ Resign: {} });
	}
	respondDraw(accept: boolean): void {
		if (this.canAct && this.state?.drawOffer?.pending) this.simple({ RespondDraw: { accept } });
	}
	armDraw(armed: boolean): void {
		this.simple({ ArmDrawOffer: { armed } });
	}
	destroy(): void {
		this.stopPlayback();
		this.treeEpoch += 1;
		this.connected = false;
		this.clearPending();
	}
	reset(): void {
		this.destroy();
		this.state = null;
		this.draft = [];
		this.tree = null;
		this.error = null;
		this.lastPass = null;
		this.drawArmed = false;
	}
}
