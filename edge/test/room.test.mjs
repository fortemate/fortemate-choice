// Exercise a real local Worker and separate Durable Object rooms. Never target a hosted service.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

const origin = 'http://127.0.0.1:8791';
const headers = { Origin: origin, 'Content-Type': 'application/json' };
const variant = { id: 'choice-2x2d6', revision: 1 };

async function create(timeControl = { Unlimited: {} }) {
	const guest = crypto.randomUUID();
	const body = {
		white: guest,
		black: guest,
		variant,
		labProtocolVersion: 1,
		rated: false,
		timeControl,
	};
	const response = await fetch(origin + '/games', {
		method: 'POST',
		headers,
		body: JSON.stringify(body),
	});
	assert.ok(response.ok, 'create game: HTTP ' + response.status);
	const { gameId, commit, tokens, provenance } = await response.json();
	assert.equal(provenance.diceAlgorithm, 'choice-2x2d6-hmac-sha256-v1');
	assert.equal(new Set(tokens.map(({ token }) => token)).size, 2);
	const path = '/games/' + gameId;
	async function read(suffix = '') {
		const response = await fetch(origin + path + suffix, { headers });
		assert.equal(response.status, 200);
		const text = await response.text();
		assert.ok(
			tokens.every(({ token }) => !text.includes(token)),
			'public response contains a seat token',
		);
		return JSON.parse(text);
	}
	const state = await read();
	assert.equal(state.commit, commit);
	assert.equal(state.lab.turn.phase, 'AwaitingPlayers');
	return { path, read, token: (seat) => tokens.find((entry) => entry.seat === seat).token };
}

async function connect(t, room) {
	const url = new URL(room.path + '/ws', origin);
	url.protocol = 'ws:';
	const ws = new WebSocket(url, { headers: { Origin: origin } });
	t.after(() => ws.close());
	const frames = [];
	ws.onmessage = ({ data }) => frames.push(JSON.parse(data));
	const closed = once(ws, 'close');
	await once(ws, 'open');
	function next(name) {
		return t.waitFor(
			() => {
				const index = frames.findIndex((frame) => name in frame);
				assert.ok(index !== -1, 'missing ' + name);
				return frames.splice(index, 1)[0][name];
			},
			{ timeout: 6000 },
		);
	}
	return {
		frames,
		next,
		closed,
		close: () => ws.close(),
		send: (frame) => ws.send(JSON.stringify(frame)),
	};
}

async function join(t, room, seat, guest, seed) {
	const client = await connect(t, room);
	client.send({ LabAuthenticate: { guest, token: room.token(seat) } });
	await t.waitFor(() => assert.ok(client.frames.length));
	assert.equal(
		client.frames.shift().LabAuthenticated?.seat,
		seat,
		'must authenticate before receiving state',
	);
	client.send({ SubmitSeed: { seed } });
	const { state, v } = await client.next('Snapshot');
	assert.equal(v, state.version);
	return { ...client, state };
}

function command(expectedVersion, action, commandId = crypto.randomUUID()) {
	return { LabCommand: { expectedVersion, action, commandId } };
}

async function apply(room, client, frame) {
	client.send(frame);
	const receipt = await client.next('LabCommandApplied');
	assert.equal(receipt.commandId, frame.LabCommand.commandId);
	const state = await room.read();
	assert.equal(state.version, receipt.appliedVersion);
	assert.ok(state.version > frame.LabCommand.expectedVersion);
	return state;
}

async function reject(client, frame, code) {
	client.send(frame);
	const refusal = await client.next('LabRejected');
	assert.equal(refusal.commandId, frame.LabCommand.commandId);
	assert.equal(refusal.code, code);
}

function firstPath(tree) {
	const moves = [];
	while (Object.keys(tree).length) {
		const [move, next] = Object.entries(tree)[0];
		moves.push(move);
		tree = next;
	}
	return moves;
}

test(
	'no state or commands before authentication, no cross-room capabilities',
	{ timeout: 15000 },
	async (t) => {
		const room = await create();
		const other = await create();
		for (const first of [
			{ Resign: {} },
			{ LabAuthenticate: { token: other.token('White'), guest: crypto.randomUUID() } },
		]) {
			const client = await connect(t, room);
			client.send(first);
			const [close] = await client.closed;
			assert.equal(close.code, 1008);
			assert.equal(client.frames.length, 0);
		}
		assert.equal((await room.read()).lab.turn.phase, 'AwaitingPlayers');
	},
);

test(
	'two seats, guarded rolls, reconnect, complete one turn and resign',
	{ timeout: 25000 },
	async (t) => {
		const room = await create();
		const guest = crypto.randomUUID();
		const seed = crypto.randomUUID().replaceAll('-', '');
		const white = await join(t, room, 'White', guest, seed);
		assert.equal((await room.read()).lab.turn.phase, 'AwaitingPlayers');
		const black = await join(
			t,
			room,
			'Black',
			crypto.randomUUID(),
			crypto.randomUUID().replaceAll('-', ''),
		);
		const start = await t.waitFor(
			async () => {
				const state = await room.read();
				assert.equal(state.lab.turn.phase, 'AwaitingFirstRoll');
				return state;
			},
			{ timeout: 8000 },
		);
		assert.equal(start.clocks, null);
		assert.equal(start.lab.turn.offers.length, 0);
		const first = command(start.version, { RollFirst: {} });
		await reject(black, first, 'WrongSeat');
		const rolled = await apply(room, white, first);
		assert.equal(rolled.lab.turn.phase, 'AwaitingSecondRoll');
		assert.equal(rolled.lab.turn.offers.length, 1);
		assert.equal((await room.read('/moves')).legalMoves, null);
		await reject(white, command(start.version, { RollSecond: {} }), 'StaleVersion');
		await reject(
			white,
			command(rolled.version, { RollSecond: {} }, first.LabCommand.commandId),
			'CommandConflict',
		);

		white.close();
		await white.closed;
		const resumed = await join(t, room, 'White', guest, seed);
		assert.deepEqual(resumed.state.lab.turn, rolled.lab.turn);
		resumed.send(first);
		const replay = await resumed.next('LabCommandApplied');
		assert.equal(replay.appliedVersion, rolled.version);
		assert.equal(replay.commandId, first.LabCommand.commandId);
		assert.deepEqual((await room.read()).lab.turn, rolled.lab.turn);

		const both = await apply(room, resumed, command(resumed.state.version, { RollSecond: {} }));
		assert.equal(both.lab.turn.phase, 'AwaitingPairChoice');
		assert.equal(both.lab.turn.offers.length, 2);
		assert.deepEqual(both.lab.turn.offers[0], rolled.lab.turn.offers[0]);
		const selected = await apply(
			room,
			resumed,
			command(both.version, { ChoosePair: { pairIndex: 1 } }),
		);
		// The selected pair may be unplayable, in which case the server passes immediately.
		if (selected.lab.turn.phase === 'PlayingSelectedPair') {
			assert.equal(selected.lab.turn.selectedPairIndex, 1);
			await reject(
				resumed,
				command(selected.version, { SubmitTurn: { moves: ['a1a8'] } }),
				'InvalidCommand',
			);
			assert.equal((await room.read()).version, selected.version);
			const moves = firstPath((await room.read('/moves')).legalMoves);
			assert.ok(moves.length === 1 || moves.length === 2);
			await apply(room, resumed, command(selected.version, { SubmitTurn: { moves } }));
		}
		const next = await room.read();
		assert.equal(next.activeSeat, 'Black');
		assert.equal(next.lab.turn.phase, 'AwaitingFirstRoll');
		assert.equal(next.lab.turn.offers.length, 0);
		assert.ok(!black.frames.some((frame) => frame.LabCommandApplied || frame.LabRejected));
		black.send({ Resign: {} });
		await t.waitFor(async () => {
			const state = await room.read();
			assert.equal(state.lab.turn.phase, 'Ended');
			assert.equal(state.status.Ended.over.termination, 'Resign');
			assert.equal(state.status.Ended.over.result.Win.side, 'White');
		});
	},
);

test(
	'a board-first submission persists once across stale commands and retries',
	{ timeout: 25000 },
	async (t) => {
		const room = await create();
		const players = {
			White: await join(t, room, 'White', crypto.randomUUID(), crypto.randomUUID()),
			Black: await join(t, room, 'Black', crypto.randomUUID(), crypto.randomUUID()),
		};
		let start = await t.waitFor(async () => {
			const state = await room.read();
			assert.equal(state.lab.turn.phase, 'AwaitingFirstRoll');
			return state;
		});

		// Real rooms use fresh dice. Pass only if neither offer is playable.
		for (;;) {
			const client = players[start.activeSeat];
			const first = await apply(room, client, command(start.version, { RollFirst: {} }));
			assert.equal(first.lab.offerTrees, undefined);
			const both = await apply(room, client, command(first.version, { RollSecond: {} }));
			const { offerTrees, turn } = both.lab;
			assert.equal(offerTrees.length, 2);
			const pairIndex = offerTrees.findIndex((tree) => Object.keys(tree).length > 0);
			if (pairIndex === -1) {
				start = await apply(room, client, command(both.version, { ChoosePair: { pairIndex: 0 } }));
				continue;
			}

			const moves = firstPath(offerTrees[pairIndex]);
			const action = { SubmitChoiceTurn: { pairIndex, moves, offerDraw: true } };
			const before = (await room.read('/transcript')).turns;
			await reject(client, command(first.version, action), 'StaleVersion');
			await reject(
				client,
				command(both.version, { SubmitChoiceTurn: { pairIndex, moves: ['a1a8'] } }),
				'InvalidCommand',
			);
			assert.deepEqual(await room.read(), both);
			const frame = command(both.version, action);
			const next = await apply(room, client, frame);
			assert.equal(next.version, both.version + 1);
			assert.notEqual(next.activeSeat, start.activeSeat);
			assert.equal(next.lab.offerTrees, undefined);
			assert.equal(next.drawOffer.pending, true);

			assert.deepEqual(await apply(room, client, frame), next);
			await reject(client, command(both.version, action), 'StaleVersion');
			const { turns } = await room.read('/transcript');
			assert.deepEqual(turns, [
				...before,
				{
					turnNumber: before.length,
					activeColor: start.activeSeat === 'White' ? 'w' : 'b',
					offers: turn.offers,
					selectedPairIndex: pairIndex,
					dice: turn.offers[pairIndex],
					moves,
					fenAfter: next.dfen,
				},
			]);
			break;
		}
	},
);

test(
	'draw arming follows the seat across tabs and stays private',
	{ timeout: 15000 },
	async (t) => {
		const room = await create();
		const guest = crypto.randomUUID();
		const seed = crypto.randomUUID();
		const white = await join(t, room, 'White', guest, seed);
		const mirror = await join(t, room, 'White', guest, seed);
		const black = await join(t, room, 'Black', crypto.randomUUID(), crypto.randomUUID());
		for (const socket of [white, mirror, black])
			assert.deepEqual(await socket.next('DrawOfferArmed'), { armed: false });
		await t.waitFor(async () =>
			assert.equal((await room.read()).lab.turn.phase, 'AwaitingFirstRoll'),
		);
		for (const [sender, armed] of [
			[white, true],
			[mirror, false],
		]) {
			sender.send({ ArmDrawOffer: { armed } });
			for (const socket of [white, mirror])
				assert.deepEqual(await socket.next('DrawOfferArmed'), { armed });
			// A later reply on the opponent's socket gives an ordering barrier without a sleep.
			const state = await room.read();
			assert.equal(state.drawOffer, null);
			await reject(black, command(state.version, { RollFirst: {} }), 'WrongSeat');
			assert.ok(!black.frames.some((frame) => 'DrawOfferArmed' in frame));
		}
	},
);

test('room alarm ends a timed decision without polling', { timeout: 10000 }, async (t) => {
	const room = await create({ SuddenDeath: { initialSeconds: 2 } });
	const white = await join(t, room, 'White', crypto.randomUUID(), crypto.randomUUID());
	const black = await join(t, room, 'Black', crypto.randomUUID(), crypto.randomUUID());
	const ended = await white.next('GameEnded');
	assert.equal(ended.over.termination, 'Timeout');
	assert.equal(ended.over.result.Win.side, 'Black');
	assert.deepEqual((await black.next('GameEnded')).over, ended.over);
	const state = await room.read();
	assert.equal(state.clocks.white, 0);
	assert.equal(state.lab.turn.offers.length, 0);
});

test(
	'rematch needs both seats, swaps them once and reveals only the caller token',
	{ timeout: 15000 },
	async (t) => {
		const room = await create();
		const guest = () => crypto.randomUUID();
		const white = await join(t, room, 'White', guest(), guest());
		await join(t, room, 'Black', guest(), guest());
		await t.waitFor(async () =>
			assert.equal((await room.read()).lab.turn.phase, 'AwaitingFirstRoll'),
		);
		white.send({ Resign: {} });
		await white.next('GameEnded');
		const post = async (seat, consent) => {
			const response = await fetch(origin + room.path + '/rematch', {
				method: 'POST',
				headers: { ...headers, 'X-Laboratory-Seat-Token': room.token(seat) },
				body: JSON.stringify({ consent }),
			});
			assert.equal(response.status, 200);
			return response.json();
		};
		const expectWaiting = async (seat, consent) => {
			const response = await post(seat, consent);
			assert.deepEqual(Object.keys(response), ['phase']);
			assert.equal(response.phase, 'awaiting_consent');
		};
		await expectWaiting('White', true);
		await expectWaiting('Black', false);
		const b = await post('Black', true);
		const w = await post('White', false);
		assert.equal(b.seat, 'White');
		assert.equal(w.seat, 'Black');
		assert.equal(w.gameId, b.gameId);
		assert.ok(w.token && b.token && w.token !== b.token);
		assert.deepEqual(Object.keys(b).sort(), ['gameId', 'phase', 'seat', 'token']);
		assert.ok((await post('Black', true)).token === b.token);
		const next = await (await fetch(origin + '/games/' + w.gameId)).json();
		assert.equal(next.lab.turn.phase, 'AwaitingPlayers');
		assert.notEqual(next.commit, (await room.read()).commit);

		const child = { path: '/games/' + w.gameId, token: () => w.token };
		const onlySeat = await join(t, child, w.seat, guest(), guest());
		onlySeat.send({ Resign: {} });
		assert.equal((await onlySeat.next('GameEnded')).over.termination, 'Aborted');

		// An aborted successor must invalidate both original consents, even on a read-only poll.
		await expectWaiting('White', false);
		await expectWaiting('Black', false);
		await expectWaiting('Black', true);
		await expectWaiting('White', false);
		const replacement = await post('White', true);
		const peer = await post('Black', false);
		assert.equal(replacement.phase, 'created');
		assert.equal(peer.phase, 'created');
		assert.ok(replacement.gameId && replacement.gameId !== w.gameId);
		assert.equal(replacement.gameId, peer.gameId);
		assert.equal(replacement.seat, w.seat);
		assert.equal(peer.seat, b.seat);
		assert.ok(replacement.token && peer.token && replacement.token !== peer.token);
		assert.ok(replacement.token !== w.token && peer.token !== b.token);
	},
);

test('rejects credentials in query, wrong origin and incompatible create', async () => {
	const room = await create();
	assert.equal((await fetch(origin + room.path + '/ws?guest=invalid')).status, 400);
	assert.equal(
		(await fetch(origin + room.path, { headers: { Origin: 'https://example.invalid' } })).status,
		403,
	);
	assert.equal(
		(await fetch(origin + '/games', { method: 'POST', headers, body: '{}' })).status,
		400,
	);
});
