import { DurableObject } from 'cloudflare:workers';
import type { InferEnv } from 'cf/config';
import type { roomConfig } from './config';
import client from '../hosting/worker';
import { privateResponse } from '../hosting/private-api';
import { isRecord } from '../src/lib/laboratory/api';
import type { LaboratoryTranscriptTurn } from '../src/lib/laboratory/records';
import type { Seat } from '../src/lib/live/liveTypes';
import {
	creation,
	end,
	exact,
	identify,
	initialDfen,
	newGame,
	opposite,
	parseCommand,
	play,
	provenance,
	seats,
	startTurn,
	state,
	uuid,
	variant,
	type Game,
} from './game.ts';

type Bindings = InferEnv<ReturnType<typeof roomConfig>>;

const error = (status: number) =>
	new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
const json = (value: unknown) => privateResponse(Response.json(value), 'GET');
const route = /^\/games\/([0-9a-f-]+)(?:\/(ws|moves|transcript|rematch))?$/;
const encoder = new TextEncoder();
async function bodyOf(request: Request) {
	if (!request.body || request.headers.get('Content-Type')?.split(';')[0] !== 'application/json')
		return;
	const reader = request.body.getReader();
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let size = 0,
		text = '';
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) return JSON.parse(text + decoder.decode()) as unknown;
			size += chunk.value.byteLength;
			if (size > 2048) {
				await reader.cancel();
				return;
			}
			text += decoder.decode(chunk.value, { stream: true });
		}
	} catch {
		return;
	}
}

export default {
	async fetch(request: Request, env: Bindings) {
		const url = new URL(request.url);
		const origin = env.ROOM_ORIGIN;
		if (url.origin !== origin) return error(403);
		if (url.pathname === '/health' && !url.search && ['GET', 'HEAD'].includes(request.method)) {
			return privateResponse(
				Response.json({
					status: 'ok',
					runtime: 'choice-rooms',
					rulesVersion: provenance.rulesVersion,
				}),
				request.method,
			);
		}
		if (url.pathname !== '/games' && !url.pathname.startsWith('/games/'))
			return client.fetch(request, { ASSETS: env.ASSETS });
		if (/[?#]/.test(url.href)) return error(400);
		const match = route.exec(url.pathname);
		const create = url.pathname === '/games';
		if (!create && (!match || !uuid.test(match[1]))) return error(404);
		const socket = match?.[2] === 'ws';
		const post = create || match?.[2] === 'rematch';
		if (request.method !== (post ? 'POST' : 'GET')) return error(405);
		const from = request.headers.get('Origin');
		if ((from !== null || socket || post) && from !== origin) return error(403);
		if (socket !== (request.headers.get('Upgrade')?.toLowerCase() === 'websocket'))
			return error(socket ? 426 : 400);
		const id = match?.[1] ?? crypto.randomUUID();
		const room = env.ROOMS.getByName(id) as DurableObjectStub<ChoiceRoom>;
		if (socket) return room.fetch(request);
		if (create) {
			const tc = creation(await bodyOf(request));
			if (!tc) return error(400);
			const game = newGame(tc, Date.now());
			if ((await room.initialize(game)) !== true) return error(409);
			return json({
				gameId: id,
				commit: game.commit,
				variant,
				labProtocolVersion: 1,
				provenance,
				tokens: seats.map((seat) => ({ seat, token: game.tokens[seat] })),
			});
		}
		if (post) {
			const body = await bodyOf(request);
			if (!exact(body, 'consent') || typeof body.consent !== 'boolean') return error(400);
			return room.rematch(request.headers.get('X-Laboratory-Seat-Token'), body.consent);
		}
		return room.readView(match?.[2]);
	},
};

type Link = { seat: Seat } | { until: number };
type Receipt = { fingerprint: string; appliedVersion: number };
type Successor = { id: string; game: Game };
const link = (ws: WebSocket): Link => ws.deserializeAttachment();
function send(ws: WebSocket, frame: unknown) {
	if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
}
function decode(message: string | ArrayBuffer, limit: number): unknown {
	if (
		typeof message !== 'string' ||
		message.length > limit ||
		encoder.encode(message).length > limit
	)
		return;
	try {
		return JSON.parse(message);
	} catch {
		return;
	}
}

export class ChoiceRoom extends DurableObject<Bindings> {
	private get kv() {
		return this.ctx.storage.kv;
	}
	private connected() {
		return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
	}
	private schedule(g: Game) {
		let deadline = Math.min(g.deadline, g.expires, ...Object.values(g.absentUntil));
		for (const ws of this.connected()) {
			const l = link(ws);
			if ('until' in l) deadline = Math.min(deadline, l.until);
		}
		// Queue the alarm in the same output gate as the state update.
		this.ctx.waitUntil(this.ctx.storage.setAlarm(deadline));
	}
	initialize(g: Game): boolean | 'aborted' {
		const now = Date.now();
		const previous = this.kv.get<Game>('game');
		if (previous) {
			if (previous.commit !== g.commit) return false;
			// The reservation still contains the original join deadline, even after play starts.
			const current = this.load(now);
			if (
				!current ||
				('Ended' in current.status && current.status.Ended.over.termination === 'Aborted')
			)
				return 'aborted';
			return true;
		}
		if (now >= g.deadline) return 'aborted';
		this.kv.put('game', g);
		this.schedule(g);
		return true;
	}
	private load(now: number) {
		const g = this.kv.get<Game>('game');
		if (!g || now >= g.expires) return;
		if (
			g.provenance.rulesVersion !== provenance.rulesVersion ||
			g.provenance.diceAlgorithm !== provenance.diceAlgorithm
		)
			throw new Error('Unsupported room version');
		const forfeit = Math.min(...Object.values(g.absentUntil));
		const first = seats.find((s) => g.absentUntil[s] === forfeit);
		if (first && forfeit < g.deadline && forfeit <= now) {
			end(g, forfeit, 'Resign', opposite(first));
			this.commit(g, now);
		} else if (now >= g.deadline && g.turn.phase !== 'Ended') {
			const timeout = g.turn.phase !== 'AwaitingPlayers';
			end(g, now, timeout ? 'Timeout' : 'Aborted', timeout ? opposite(g.active) : undefined);
			this.commit(g, now);
		}
		return g;
	}
	async alarm() {
		const now = Date.now();
		for (const ws of this.connected()) {
			const l = link(ws);
			if ('until' in l && l.until <= now) ws.close(1008);
		}
		const g = this.load(now);
		if (g) this.schedule(g);
		else {
			for (const ws of this.connected()) ws.close(1000);
			await this.ctx.storage.deleteAll();
		}
	}
	private history() {
		return Array.from(
			this.kv.list<LaboratoryTranscriptTurn>({ prefix: 'turn:' }),
			([, turn]) => turn,
		);
	}
	readView(view?: string) {
		const now = Date.now(),
			g = this.load(now);
		if (!g) return error(404);
		if (view === 'transcript') {
			const complete = 'Ended' in g.status && g.status.Ended.over.termination !== 'Aborted';
			const { White: white, Black: black } = g.seeds;
			return json({
				schemaVersion: 1,
				variant,
				provenance: g.provenance,
				timeControl: g.timeControl,
				initialDfen,
				status: g.status,
				completeness: complete ? 'complete' : 'incomplete',
				turns: this.history(),
				currentTurn: g.turn,
				fairness:
					complete && white && black
						? { commit: g.commit, serverSeed: g.serverSeed, clientSeeds: { white, black } }
						: null,
			});
		}
		const snapshot = state(g, now);
		const { version, dfen, dicePending, legalMoves } = snapshot;
		return json(view === 'moves' ? { version, dfen, dicePending, legalMoves } : snapshot);
	}
	async rematch(token: string | null, consent: boolean) {
		const g = this.load(Date.now());
		if (!g) return error(404);
		const caller = identify(g, token);
		if (!caller) return error(403);
		if (!('Ended' in g.status) || g.status.Ended.over.termination === 'Aborted') return error(409);
		if (consent) this.kv.put('consent:' + caller, true);
		if (!seats.every((s) => this.kv.get('consent:' + s)))
			return json({ phase: 'awaiting_consent' });
		// Reserve a single successor before crossing the object boundary. Retry the same
		// initialization after a lost reply, never overwrite a child that already started.
		let next = this.kv.get<Successor>('successor');
		if (!next) {
			next = { id: crypto.randomUUID(), game: newGame(g.timeControl, Date.now()) };
			this.kv.put('successor', next);
		}
		const child = this.env.ROOMS.getByName(next.id) as DurableObjectStub<ChoiceRoom>;
		const result = await child.initialize(next.game);
		// Another request can retire this reservation while the child RPC is in flight.
		if (this.kv.get<Successor>('successor')?.id !== next.id)
			return json({ phase: 'awaiting_consent' });
		if (result === 'aborted') {
			this.ctx.storage.transactionSync(() => {
				this.kv.delete('successor');
				for (const seat of seats) this.kv.delete('consent:' + seat);
				if (consent) this.kv.put('consent:' + caller, true);
			});
			return json({ phase: 'awaiting_consent' });
		}
		if (!result) return error(409);
		const seat = opposite(caller);
		return json({ phase: 'created', gameId: next.id, seat, token: next.game.tokens[seat] });
	}
	async fetch() {
		const now = Date.now(),
			g = this.load(now);
		if (!g) return error(404);
		if (this.connected().length >= 12) return error(429);
		const [browser, ws] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(ws);
		ws.serializeAttachment({ until: now + 5000 });
		this.schedule(g);
		return new Response(null, { status: 101, webSocket: browser });
	}
	private snapshot(ws: WebSocket, g: Game, now: number) {
		const history = this.history().map(
			({ activeColor, dice, moves, fenAfter, offers, selectedPairIndex }) => ({
				seat: activeColor === 'w' ? 'White' : 'Black',
				dice,
				moves,
				fenAfter,
				labChoice: { offers, selectedPairIndex },
			}),
		);
		send(ws, { Snapshot: { v: g.version, state: state(g, now), history } });
	}
	private commit(
		g: Game,
		now: number,
		turn?: LaboratoryTranscriptTurn,
		receipt?: { key: string; fingerprint: string },
	) {
		const v = ++g.version;
		this.ctx.storage.transactionSync(() => {
			this.kv.put('game', g);
			if (turn) this.kv.put('turn:' + String(turn.turnNumber).padStart(16, '0'), turn);
			if (receipt)
				this.kv.put(receipt.key, { fingerprint: receipt.fingerprint, appliedVersion: v });
		});
		this.schedule(g);
		const snapshot = state(g, now);
		for (const ws of this.connected()) {
			const l = link(ws);
			if (!('seat' in l)) continue;
			if (turn) {
				const seat = turn.activeColor === 'w' ? 'White' : 'Black';
				send(ws, { TurnPlayed: { v, seat, moves: turn.moves, fenAfter: turn.fenAfter } });
				if (seat === l.seat) send(ws, { DrawOfferArmed: { armed: false } });
			}
			if ('Ended' in g.status) send(ws, { GameEnded: { v, over: g.status.Ended.over } });
			else
				send(ws, {
					LabTurnChanged: {
						v,
						seat: g.active,
						lab: snapshot.lab,
						dfen: g.dfen,
						clocks: snapshot.clocks,
					},
				});
			send(ws, { Snapshot: { v, state: snapshot } });
		}
	}
	private command(ws: WebSocket, g: Game, seat: Seat, body: unknown, now: number) {
		const command = parseCommand(body);
		const commandId =
			isRecord(body) && typeof body.commandId === 'string' && /^[\w-]{1,64}$/.test(body.commandId)
				? body.commandId
				: null;
		const reject = (code: string) =>
			send(ws, {
				LabRejected: {
					v: g.version,
					commandId,
					code,
					reason: code,
					resync: code === 'StaleVersion',
				},
			});
		if (typeof command === 'string') return reject(command);
		const key = 'receipt:' + seat + ':' + command.commandId;
		const fingerprint = JSON.stringify(command);
		const prior = this.kv.get<Receipt>(key);
		if (prior) {
			if (prior.fingerprint !== fingerprint) return reject('CommandConflict');
			send(ws, { LabCommandApplied: { commandId, appliedVersion: prior.appliedVersion } });
			return this.snapshot(ws, g, now);
		}
		const result = play(g, seat, command, now);
		if (typeof result === 'string') return reject(result);
		this.commit(g, now, result, { key, fingerprint });
		send(ws, { LabCommandApplied: { commandId, appliedVersion: g.version } });
	}
	private ready(g: Game, now: number) {
		if (g.turn.phase !== 'AwaitingPlayers') return;
		const present = this.connected().map(link);
		if (!seats.every((s) => g.seeds[s] && present.some((l) => 'seat' in l && l.seat === s))) return;
		startTurn(g, now);
		this.commit(g, now);
	}
	webSocketClose(ws: WebSocket) {
		const l = link(ws);
		if (!l || !('seat' in l)) return;
		const now = Date.now();
		const g = this.load(now);
		if (!g || g.turn.phase === 'Ended' || g.turn.phase === 'AwaitingPlayers') return;
		if (
			this.connected().some((other) => {
				const peer = link(other);
				return other !== ws && 'seat' in peer && peer.seat === l.seat;
			})
		)
			return;
		g.absentUntil[l.seat] ??= now + 30000;
		this.kv.put('game', g);
		this.schedule(g);
	}
	webSocketError(ws: WebSocket) {
		this.webSocketClose(ws);
	}
	private setDrawIntent(g: Game, seat: Seat, armed: boolean) {
		g.armed[seat] = armed;
		this.kv.put('game', g);
		for (const peer of this.connected()) {
			const recipient = link(peer);
			if ('seat' in recipient && recipient.seat === seat) send(peer, { DrawOfferArmed: { armed } });
		}
	}
	webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
		const now = Date.now(),
			g = this.load(now);
		if (!g) return ws.close(1008);
		const l = link(ws);
		if ('until' in l) {
			const frame = decode(message, 1024);
			if (
				now >= l.until ||
				!exact(frame, 'LabAuthenticate') ||
				!exact(frame.LabAuthenticate, 'token', 'guest')
			)
				return ws.close(1008);
			const { guest, token } = frame.LabAuthenticate;
			const seat = identify(g, token);
			if (!seat || typeof guest !== 'string' || !uuid.test(guest)) return ws.close(1008);
			ws.serializeAttachment({ seat });
			if (g.absentUntil[seat]) {
				delete g.absentUntil[seat];
				this.kv.put('game', g);
			}
			this.schedule(g);
			send(ws, { LabAuthenticated: { seat } });
			this.snapshot(ws, g, now);
			send(ws, { DrawOfferArmed: { armed: g.armed[seat] } });
			this.ready(g, now);
			return;
		}
		const { seat } = l;
		const frame = decode(message, 4096);
		if (exact(frame, 'LabCommand')) return this.command(ws, g, seat, frame.LabCommand, now);
		if (exact(frame, 'SubmitSeed') && exact(frame.SubmitSeed, 'seed')) {
			const seed = frame.SubmitSeed.seed;
			if (typeof seed !== 'string' || seed.length < 16 || seed.length > 256 || !seed.isWellFormed())
				return ws.close(1008);
			if (g.turn.phase === 'AwaitingPlayers' && !g.seeds[seat]) {
				g.seeds[seat] = seed;
				this.kv.put('game', g);
			}
			return this.ready(g, now);
		}
		const reject = () => send(ws, { Rejected: { v: g.version, seat, reason: 'Unavailable' } });
		if (g.turn.phase === 'Ended') return reject();
		if (exact(frame, 'Resign') && exact(frame.Resign)) {
			if (g.turn.phase === 'AwaitingPlayers') end(g, now, 'Aborted');
			else end(g, now, 'Resign', opposite(seat));
		} else if (
			exact(frame, 'ArmDrawOffer') &&
			exact(frame.ArmDrawOffer, 'armed') &&
			typeof frame.ArmDrawOffer.armed === 'boolean' &&
			!g.pending &&
			g.lastOffer !== seat
		) {
			return this.setDrawIntent(g, seat, frame.ArmDrawOffer.armed);
		} else if (
			exact(frame, 'RespondDraw') &&
			exact(frame.RespondDraw, 'accept') &&
			typeof frame.RespondDraw.accept === 'boolean' &&
			g.pending &&
			seat === g.active
		) {
			g.pending = false;
			if (frame.RespondDraw.accept) end(g, now, 'Draw');
		} else return reject();
		this.commit(g, now);
	}
}
