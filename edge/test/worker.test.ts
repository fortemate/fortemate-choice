// @vitest-environment node
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker, { ChoiceRoom } from '../worker.ts';
import { newGame, variant, type Game } from '../game.ts';
import type { RematchView } from '../../src/lib/laboratory/protocol';
import type { Seat } from '../../src/lib/live/liveTypes';

// Exercise the real handlers with deterministic storage, sockets and time.
// room.test.mjs separately exercises the upgrade and persistence APIs in workerd.
vi.mock('cloudflare:workers', () => ({
	DurableObject: class {
		constructor(
			readonly ctx: object,
			readonly env: object,
		) {}
	},
}));

const origin = 'http://127.0.0.1:8791';
const headers = { origin, 'content-type': 'application/json' };

class Endpoint {
	frames: object[] = [];
	attachment: unknown;
	wire: WebSocket = Object.create(null);
	constructor() {
		Object.assign(this.wire, {
			readyState: 1,
			send: (data: string) => this.frames.push(JSON.parse(data)),
			serializeAttachment: (link: unknown) => (this.attachment = structuredClone(link)),
			deserializeAttachment: () => structuredClone(this.attachment),
			close: vi.fn(() => Object.assign(this.wire, { readyState: 3 })),
		});
	}
}

function fixture(agentDigest = '0'.repeat(64)) {
	const data = new Map<string, unknown>();
	const sockets: Endpoint[] = [];
	const setAlarm = vi.fn(async (_when: number) => {});
	const ctx = {
		storage: {
			kv: {
				get: (key: string) => structuredClone(data.get(key)),
				delete: (key: string) => data.delete(key),
				put: (key: string, value: unknown) => data.set(key, structuredClone(value)),
				list: ({ prefix }: { prefix: string }) =>
					[...data].filter(([key]) => key.startsWith(prefix)),
			},
			transactionSync: (run: () => void) => run(),
			setAlarm,
			deleteAll: async () => data.clear(),
		},
		getWebSockets: () => sockets.map((s) => s.wire),
		acceptWebSocket: (ws: WebSocket) => sockets.push(Object.assign(new Endpoint(), { wire: ws })),
		waitUntil: vi.fn(),
	};
	const initialize = vi.fn<
		(
			game: Game,
		) => ReturnType<ChoiceRoom['initialize']> | Promise<ReturnType<ChoiceRoom['initialize']>>
	>(() => true);
	const getByName = vi.fn((id: string) => (id === gameId ? room : { initialize }));
	const env = {
		ROOM_ORIGIN: origin,
		HUNTER_SHA256: agentDigest,
		ASSETS: { fetch: () => new Response('client') },
		ROOMS: { getByName },
	} as unknown as Parameters<typeof worker.fetch>[1];
	const gameId = crypto.randomUUID();
	const room: ChoiceRoom = Reflect.construct(ChoiceRoom, [ctx, env]);
	const game = newGame({ Unlimited: {} }, Date.now());
	function connect(seat?: Seat) {
		const peer = new Endpoint();
		sockets.push(peer);
		peer.attachment = { until: Date.now() + 5000 };
		const send = (frame: unknown) => room.webSocketMessage(peer.wire, JSON.stringify(frame));
		if (seat) send({ LabAuthenticate: { token: game.tokens[seat], guest: crypto.randomUUID() } });
		return Object.assign(peer, { send });
	}
	function start() {
		room.initialize(game);
		const white = connect('White');
		const black = connect('Black');
		white.send({ SubmitSeed: { seed: crypto.randomUUID() } });
		black.send({ SubmitSeed: { seed: crypto.randomUUID() } });
		return { white, black };
	}
	function request(path: string, init?: RequestInit) {
		return worker.fetch(new Request(new URL(path, origin), init), env);
	}
	return {
		room,
		connect,
		start,
		game,
		setAlarm,
		data,
		sockets,
		initialize,
		getByName,
		request,
		path: '/games/' + gameId,
		current: () => structuredClone(data.get('game') as Game),
	};
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.stubGlobal(
		'WebSocketPair',
		class {
			0 = new Endpoint().wire;
			1 = new Endpoint().wire;
		},
	);
	// Node's native Response refuses 101. Map the successful upgrade only.
	vi.stubGlobal(
		'Response',
		class extends Response {
			constructor(body?: BodyInit | null, init?: ResponseInit) {
				super(body, init?.status === 101 ? { status: 200 } : init);
				if (init?.status === 101) Object.defineProperty(this, 'status', { value: 101 });
			}
		},
	);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('separates static assets and health from private room routes', async () => {
	const { request, path, getByName } = fixture();
	expect(await (await request('/')).text()).toBe('client');
	expect(await (await request('/health')).json()).toMatchObject({ status: 'ok' });
	expect((await request('/health', { method: 'HEAD' })).body).toBeNull();
	for (const [url, options, status] of [
		['http://127.0.0.1:8792/games', {}, 403],
		['/games', {}, 405],
		['/games/abc', {}, 404],
		['/games/unknown', {}, 404],
		[path + '?mode=test', {}, 400],
		[path, { headers: { origin: 'http://localhost' } }, 403],
		[path, { headers: { upgrade: 'websocket' } }, 400],
		[path + '/ws', {}, 403],
		[path + '/ws', { headers }, 426],
		['/games', { method: 'POST' }, 403],
	] as const) {
		expect((await request(url, options)).status).toBe(status);
	}
	expect(getByName).not.toHaveBeenCalled();
	expect((await request(path)).status).toBe(404);
});

it('validates bounded JSON, creates a room and forwards private rematch credentials', async () => {
	const { request, initialize, path, room, game } = fixture();
	const post = { method: 'POST', headers };
	for (const body of [undefined, '{', '{}', ' '.repeat(2049), new Uint8Array([255])])
		expect((await request('/games', { ...post, body })).status).toBe(400);
	expect(
		(await request('/games', { method: 'POST', headers: { origin }, body: '{}' })).status,
	).toBe(400);
	const body = JSON.stringify({
		white: crypto.randomUUID(),
		black: crypto.randomUUID(),
		timeControl: game.timeControl,
		variant,
		labProtocolVersion: 1,
	});
	const created = await request('/games', { ...post, body });
	expect(await created.json()).toMatchObject({
		variant,
		labProtocolVersion: 1,
		tokens: [{ seat: 'White' }, { seat: 'Black' }],
	});
	initialize.mockReturnValueOnce(false);
	expect((await request('/games', { ...post, body })).status).toBe(409);
	const url = path + '/rematch';
	for (const invalid of [{}, { consent: 0 }])
		expect((await request(url, { ...post, body: JSON.stringify(invalid) })).status).toBe(400);
	const rematch = { ...post, body: JSON.stringify({ consent: true }) };
	expect((await request(url, rematch)).status).toBe(404);
	room.initialize(game);
	expect((await request(url, rematch)).status).toBe(403);
	expect(
		(
			await request(url, {
				...rematch,
				headers: { ...headers, 'X-Laboratory-Seat-Token': game.tokens.White },
			})
		).status,
	).toBe(409);
	expect(await (await request(path + '/moves')).json()).toMatchObject({
		legalMoves: null,
		version: 0,
	});
});

it('limits connections and expires idle handshakes, unjoined games and retained data', async () => {
	const { room, request, path, game, setAlarm, sockets, connect, data } = fixture();
	const upgrade = () => request(path + '/ws', { headers: { origin, upgrade: 'websocket' } });
	expect((await upgrade()).status).toBe(404);
	expect(room.initialize(game)).toBe(true);
	expect(room.initialize(game)).toBe(true);
	expect(room.initialize(newGame(game.timeControl, Date.now()))).toBe(false);
	expect((await upgrade()).status).toBe(101);
	expect(setAlarm).toHaveBeenLastCalledWith(Date.now() + 5000);
	const waiting = connect('White');
	room.webSocketClose(waiting.wire);
	while (sockets.length < 12) connect();
	expect((await upgrade()).status).toBe(429);
	vi.setSystemTime(Date.now() + 5000);
	await room.alarm();
	expect(sockets[0].wire.close).toHaveBeenCalledWith(1008);
	expect(setAlarm).toHaveBeenLastCalledWith(game.deadline);
	vi.setSystemTime(game.deadline);
	await room.alarm();
	expect(await room.readView('transcript').json()).toMatchObject({
		completeness: 'incomplete',
		fairness: null,
		status: { Ended: { over: { termination: 'Aborted' } } },
	});
	expect((await room.rematch(game.tokens.White, true)).status).toBe(409);
	vi.setSystemTime(game.expires);
	await room.alarm();
	expect(waiting.wire.close).toHaveBeenCalledWith(1000);
	expect(data.size).toBe(0);
});

it('rejects invalid authentication, expired handshakes and invalid contributions', () => {
	const { connect, room, game } = fixture();
	const auth = { token: game.tokens.White, guest: crypto.randomUUID() };
	const anonymous = connect();
	anonymous.send({});
	expect(anonymous.wire.close).toHaveBeenCalledWith(1008);
	room.initialize(game);
	for (const raw of [
		new ArrayBuffer(1),
		'{',
		'x'.repeat(1025),
		'é'.repeat(600),
		'{}',
		...[{}, { ...auth, guest: 0 }, { ...auth, guest: 'invalid' }, { ...auth, token: '' }].map(
			(LabAuthenticate) => JSON.stringify({ LabAuthenticate }),
		),
	]) {
		const peer = connect();
		room.webSocketMessage(peer.wire, raw);
		expect(peer.wire.close).toHaveBeenCalledWith(1008);
		expect(peer.frames).toHaveLength(0);
		room.webSocketClose(peer.wire);
	}
	const late = connect();
	vi.setSystemTime(Date.now() + 5000);
	late.send({ LabAuthenticate: auth });
	expect(late.wire.close).toHaveBeenCalledWith(1008);
	for (const seed of [0, 'short', 'x'.repeat(257), 'x'.repeat(16) + '\ud800']) {
		const peer = connect('White');
		peer.send({ SubmitSeed: { seed } });
		expect(peer.wire.close).toHaveBeenCalledWith(1008);
	}
});

it('keeps the first contribution private and immutable before and after the second seat joins', async () => {
	const { room, game, connect, current } = fixture();
	room.initialize(game);
	const white = connect('White');
	const first = crypto.randomUUID();
	white.send({ SubmitSeed: { seed: first } });
	white.send({ SubmitSeed: { seed: crypto.randomUUID() } });
	const black = connect('Black');
	black.send({ SubmitSeed: { seed: crypto.randomUUID() } });
	white.send({ SubmitSeed: { seed: crypto.randomUUID() } });
	expect(current().seeds.White === first).toBe(true);
	const publicState = await room.readView().text();
	expect(publicState.includes(first)).toBe(false);
	expect(publicState.includes(game.serverSeed)).toBe(false);
	expect(JSON.parse(publicState).lab.turn.offers).toEqual([]);
	white.wire.close();
	const count = white.frames.length;
	white.send({ LabCommand: null });
	expect(white.frames).toHaveLength(count);
});

it('checks provenance before serving recovered state', () => {
	const { room, data, game } = fixture();
	for (const key of ['rulesVersion', 'diceAlgorithm']) {
		data.set('game', { ...game, provenance: { ...game.provenance, [key]: 'unsupported' } });
		expect(() => room.readView()).toThrow('Unsupported room version');
	}
});

it('clears disconnect deadlines on reconnect and forfeits only the last disconnected seat', async () => {
	const { room, start, connect, current } = fixture();
	const { white } = start();
	const other = connect('White');
	white.wire.close();
	room.webSocketError(white.wire);
	expect(current().absentUntil).toEqual({});
	other.wire.close();
	room.webSocketClose(other.wire);
	expect(current().absentUntil.White).toBe(Date.now() + 30000);
	const back = connect('White');
	expect(current().absentUntil).toEqual({});
	back.wire.close();
	room.webSocketClose(back.wire);
	vi.setSystemTime(Date.now() + 30000);
	await room.alarm();
	expect(current().status).toMatchObject({
		Ended: { over: { termination: 'Resign', result: { Win: { side: 'Black' } } } },
	});
});

it('expires active clocks exactly once', async () => {
	const { room, start, current } = fixture();
	start();
	vi.setSystemTime(current().deadline);
	await room.alarm();
	const final = current();
	expect(final.status).toMatchObject({ Ended: { over: { termination: 'Timeout' } } });
	await room.alarm();
	expect(current().version).toBe(final.version);
});

it('aborts on early resignation and refuses actions after termination', () => {
	const { room, game, current, connect } = fixture();
	room.initialize(game);
	const white = connect('White');
	white.send({ Resign: {} });
	expect(current().status).toMatchObject({ Ended: { over: { termination: 'Aborted' } } });
	white.send({ Resign: {} });
	expect(white.frames.at(-1)).toHaveProperty('Rejected');
	room.webSocketClose(white.wire);
});

it('creates one color-swapped successor even after an uncertain initialization', async () => {
	const { room, start, game, initialize } = fixture();
	const { white } = start();
	white.send({ Resign: {} });
	const rematch = async (seat: Seat, consent: boolean) =>
		(await room.rematch(game.tokens[seat], consent)).json() as Promise<RematchView>;
	expect(await rematch('White', true)).toEqual({ phase: 'awaiting_consent' });
	expect(await rematch('Black', false)).toEqual({ phase: 'awaiting_consent' });
	initialize.mockReturnValueOnce(false);
	expect((await room.rematch(game.tokens.Black, true)).status).toBe(409);
	const one = await rematch('Black', false);
	const two = await rematch('White', true);
	expect(one).toMatchObject({ seat: 'White', phase: 'created' });
	expect(two).toMatchObject({ seat: 'Black', gameId: one.gameId });
	expect(one.token !== two.token).toBe(true);
});

it('rejects an expired reservation even when the join alarm has not run', () => {
	const { room, game, current } = fixture();
	const reservation = structuredClone(game);
	room.initialize(game);
	vi.setSystemTime(game.deadline);
	expect(room.initialize(reservation)).toBe('aborted');
	expect(current().status).toMatchObject({ Ended: { over: { termination: 'Aborted' } } });
	expect(room.initialize(reservation)).toBe('aborted');
	const missing = fixture();
	expect(missing.room.initialize(reservation)).toBe('aborted');
	expect(missing.data.has('game')).toBe(false);
});

it('preserves an active successor past its original join deadline', () => {
	const { room, game, start, current } = fixture();
	vi.setSystemTime(game.deadline - 1000);
	start();
	const before = current();
	vi.setSystemTime(game.deadline);
	expect(room.initialize(game)).toBe(true);
	expect(current()).toMatchObject({
		version: before.version,
		turn: before.turn,
		deadline: before.deadline,
	});
});

it.each([true, false])(
	'renews consent after expiry and ignores late replies (first request consents=%s)',
	async (consent) => {
		const { room, start, game, initialize } = fixture();
		start().white.send({ Resign: {} });
		const rematch = async (seat: Seat, consent: boolean) =>
			(await room.rematch(game.tokens[seat], consent)).json() as Promise<RematchView>;
		const waiting = 'awaiting_consent';
		const child = fixture();
		initialize.mockImplementation((g) => child.room.initialize(g));
		expect((await rematch('White', true)).phase).toBe(waiting);
		const first = await rematch('Black', true);
		expect(first.phase).toBe('created');
		vi.setSystemTime(child.current().deadline);
		const late = Promise.withResolvers<ReturnType<ChoiceRoom['initialize']>>();
		initialize.mockReturnValueOnce(late.promise);
		const pending = rematch('Black', false);
		expect((await rematch('White', consent)).phase).toBe(waiting);
		expect((await rematch('Black', false)).phase).toBe(waiting);
		if (!consent) expect((await rematch('White', true)).phase).toBe(waiting);
		initialize.mockReturnValue(true);
		const replacement = await rematch('Black', true);
		expect(replacement.phase).toBe('created');
		expect(replacement.gameId).not.toBe(first.gameId);
		late.resolve('aborted');
		expect((await pending).phase).toBe(waiting);
		expect(await rematch('White', false)).toMatchObject({
			gameId: replacement.gameId,
			seat: 'Black',
		});
	},
);

it('sends each draw intent exactly once to all and only authenticated same-seat tabs', () => {
	const { start, connect } = fixture();
	const { white, black } = start();
	const second = connect('White');
	const guest = connect();
	for (const armed of [true, false]) {
		for (const socket of [white, second, black, guest]) socket.frames.length = 0;
		(armed ? white : second).send({ ArmDrawOffer: { armed } });
		const expected = [{ DrawOfferArmed: { armed } }];
		expect(white.frames).toEqual(expected);
		expect(second.frames).toEqual(expected);
		expect(black.frames).toEqual([]);
		expect(guest.frames).toEqual([]);
	}
});

it.each([true, false])(
	'stores receipts and passes, gates draw response (accept=%s)',
	async (accept) => {
		const { start, current, data, connect, room } = fixture();
		const forcePass = () =>
			data.set('game', {
				...current(),
				hidden: [
					[6, 6],
					[6, 6],
				],
			});
		const { white, black } = start();
		const unauthenticated = connect();
		white.send({ LabCommand: null });
		expect(white.frames.at(-1)).toMatchObject({
			LabRejected: { commandId: null, code: 'InvalidCommand' },
		});
		const roll = {
			LabCommand: {
				expectedVersion: current().version,
				commandId: 'first',
				action: { RollFirst: {} },
			},
		};
		black.send(roll);
		expect(black.frames.at(-1)).toMatchObject({ LabRejected: { code: 'WrongSeat' } });
		white.send({ ArmDrawOffer: { armed: true } });
		expect(white.frames.at(-1)).toEqual({ DrawOfferArmed: { armed: true } });
		// Force unplayable pairs for both colors on the initial board.
		forcePass();
		white.send(roll);
		const version = current().version;
		white.send(roll);
		expect(white.frames.at(-2)).toMatchObject({ LabCommandApplied: { appliedVersion: version } });
		expect(white.frames.at(-1)).toHaveProperty('Snapshot');
		white.send({ LabCommand: { ...roll.LabCommand, expectedVersion: version } });
		expect(white.frames.at(-1)).toMatchObject({ LabRejected: { code: 'CommandConflict' } });
		for (const [i, peer] of [white, black].entries()) {
			if (i === 1) {
				forcePass();
				peer.send({
					...roll,
					LabCommand: { ...roll.LabCommand, expectedVersion: current().version },
				});
			}
			for (const action of [{ RollSecond: {} }, { ChoosePair: { pairIndex: 0 } }])
				peer.send({
					LabCommand: {
						expectedVersion: current().version,
						commandId: crypto.randomUUID(),
						action,
					},
				});
			expect(peer.frames).toContainEqual(
				expect.objectContaining({ TurnPlayed: expect.objectContaining({ moves: [] }) }),
			);
			if (i === 0) {
				expect(current().pending).toBe(true);
				white.send({ RespondDraw: { accept } });
				expect(white.frames.at(-1)).toHaveProperty('Rejected');
				black.send({ RespondDraw: { accept } });
				if (accept) break;
			}
		}
		expect(unauthenticated.frames).toHaveLength(0);
		const transcript = (await room.readView('transcript').json()) as {
			turns: unknown[];
			completeness: string;
			fairness: unknown;
		};
		expect(transcript.turns).toHaveLength(accept ? 1 : 2);
		expect(transcript.completeness).toBe(accept ? 'complete' : 'incomplete');
		expect(Boolean(transcript.fairness)).toBe(accept);
		const joined = connect('Black');
		expect(joined.frames[1]).toHaveProperty(
			'Snapshot.history',
			expect.arrayContaining([expect.objectContaining({ seat: 'White' })]),
		);
	},
);

it('rejects unauthorized Hunter requests and isolates the bot capability from the client', async () => {
	const { request, room, getByName, initialize, sockets } = fixture();
	const url = '/games/hunter/White';
	const post = { method: 'POST', headers: { origin, 'X-Choice-Hunter': '1' } };
	expect((await request(url, { method: 'POST' })).status).toBe(403);
	expect((await request(url + '?id=extra', post)).status).toBe(400);
	expect(
		(await request('/games/hunter/agent', { headers: { origin, upgrade: 'websocket' } })).status,
	).toBe(403);
	expect((await request(url, { ...post, body: 'invalid' })).status).toBe(400);
	expect((await room.startHunter('White', 'test')).status).toBe(503);
	expect(initialize).not.toHaveBeenCalled();
	const agent = new Endpoint();
	agent.attachment = { agent: true };
	sockets.push(agent);
	getByName.mockReturnValueOnce(room);
	const start = request(url, post);
	await vi.waitFor(() => expect(agent.frames).toHaveLength(1));
	const game = initialize.mock.calls[0][0];
	const { gameId } = agent.frames[0] as { gameId: string };
	expect(agent.frames[0]).toEqual({ gameId, seat: 'Black', token: game.tokens.Black });
	room.webSocketMessage(agent.wire, JSON.stringify({ gameId, ready: true }));
	const response = await start;
	expect(response.headers.get('Cache-Control')).toBe('no-store');
	expect(await response.json()).toEqual({
		gameId,
		seat: 'White',
		token: game.tokens.White,
		commit: game.commit,
	});
	expect((await room.startHunter('White', 'local')).status).toBe(429);
});

it('authenticates the agent before forwarding the upgrade without its credentials', async () => {
	const key = randomBytes(32).toString('hex');
	const { request, room, getByName, sockets } = fixture(
		createHash('sha256').update(key).digest('hex'),
	);
	const path = '/games/hunter/agent';
	const upgrade = { origin, upgrade: 'websocket' };
	expect((await request(path, { headers })).status).toBe(426);
	expect(
		(await request(path, { headers: { ...upgrade, authorization: 'Bearer ' + '0'.repeat(64) } }))
			.status,
	).toBe(403);
	expect((await request('/games/hunter/Black', { headers })).status).toBe(405);
	expect((await request('/games/hunter/Black', { method: 'POST', headers })).status).toBe(400);
	expect((await request('/games/hunter/other', { headers })).status).toBe(404);
	const forward = vi.spyOn(room, 'fetch').mockReturnValueOnce(new Response(null, { status: 101 }));
	getByName.mockReturnValueOnce(room);
	expect(
		(await request(path, { headers: { ...upgrade, authorization: 'Bearer ' + key } })).status,
	).toBe(101);
	expect(forward).toHaveBeenCalledWith(origin + path, { headers: { Upgrade: 'websocket' } });
	forward.mockRestore();
	const connect = () => room.fetch(new Request(origin + path, { headers: upgrade }));
	expect((await connect()).status).toBe(101);
	const first = sockets[0].wire;
	expect(first.deserializeAttachment()).toEqual({ agent: true });
	await connect();
	expect(first.close).toHaveBeenCalledWith(1000);
	const second = sockets[1].wire;
	const send = vi.spyOn(second, 'send').mockImplementation(() => {});
	room.webSocketMessage(second, 'ping');
	expect(send).toHaveBeenCalledWith('pong');
	room.webSocketMessage(second, '{}');
	expect(second.close).toHaveBeenCalledWith(1008);
});

it('counts initializing rooms toward the start limit and releases all failed reservations', async () => {
	const { room, sockets, initialize } = fixture();
	const agent = new Endpoint();
	agent.attachment = { agent: true };
	sockets.push(agent);
	const init = Promise.withResolvers<boolean>();
	initialize.mockReturnValue(init.promise);
	const starts = Array.from({ length: 6 }, (_, index) => room.startHunter('White', String(index)));
	expect((await room.startHunter('Black', 'overflow')).status).toBe(429);
	expect(initialize).toHaveBeenCalledTimes(6);
	init.resolve(false);
	expect((await Promise.all(starts)).map((r) => r.status)).toEqual(Array(6).fill(503));
	expect((await room.startHunter('White', 'retry')).status).toBe(503);
	expect(initialize).toHaveBeenCalledTimes(7);
});

it('never returns a seat when the agent fails, times out or disconnects', async () => {
	vi.useFakeTimers();
	const { room, sockets, initialize } = fixture();
	const agent = new Endpoint();
	agent.attachment = { agent: true };
	sockets.push(agent);
	initialize.mockReturnValueOnce(false);
	expect((await room.startHunter('Black', 'first')).status).toBe(503);
	const pending = room.startHunter('Black', 'second');
	await vi.advanceTimersByTimeAsync(10000);
	expect((await pending).status).toBe(503);
	const retry = room.startHunter('Black', 'second');
	await vi.advanceTimersByTimeAsync(0);
	room.webSocketClose(agent.wire);
	expect((await retry).status).toBe(503);
	vi.spyOn(agent.wire, 'send').mockImplementationOnce(() => {
		throw new Error('closed');
	});
	expect((await room.startHunter('Black', 'third')).status).toBe(503);
	expect(vi.getTimerCount()).toBe(0);
});
