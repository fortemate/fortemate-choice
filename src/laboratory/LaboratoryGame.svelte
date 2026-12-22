<script lang="ts">
	/** Laboratory gameplay presents the server's stages and submits explicit immutable decisions. */
	import { onMount, tick } from 'svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { diceIn, type LaboratoryGame } from '#lib/laboratory/game.svelte.js';
	import type { PairIndex } from '#lib/laboratory/protocol.js';
	import type { Seat } from '#lib/live/liveTypes.js';
	import LaboratoryPlayBoard from './LaboratoryPlayBoard.svelte';
	import './game.css';
	let { game, hunter = false }: { game: LaboratoryGame; hunter?: boolean } = $props();
	let controls = $state<HTMLElement>();
	let source = $state<string | null>(null);
	let board = $state<{ focusBoard(): void }>();
	let resigning = $state(false);
	let resignPanel = $state<HTMLDivElement>();
	let resignButton = $state<HTMLButtonElement>();
	let clockTick = $state(0);
	onMount(() => {
		const timer = setInterval(() => (clockTick += 1), 200);
		return () => clearInterval(timer);
	});
	function clock(seat: Seat): string {
		void clockTick;
		return game.clock(seat);
	}
	const pieceLetters = ['', 'P', 'N', 'B', 'R', 'Q', 'K'];
	const names = [
		'',
		m.lab_game_pawn(),
		m.lab_game_knight(),
		m.lab_game_bishop(),
		m.lab_game_rook(),
		m.lab_game_queen(),
		m.lab_game_king(),
	];
	const colorName = (seat: Seat) =>
		seat === 'White' ? m.laboratory_white() : m.laboratory_black();
	const step = $derived(game.hunterStep);
	const position = $derived(step?.before ?? game.state);
	const hunterCaption = $derived(
		step
			? (step.pass ? m.lab_game_hunter_pass : m.lab_game_hunter_selected)({ number: step.pair + 1 })
			: '',
	);
	const turn = $derived(position?.lab.turn);
	const selectedPair = $derived(step?.pair ?? turn?.selectedPairIndex);
	const phase = $derived(turn?.phase);
	const otherSeat: Seat = $derived(game.seat === 'White' ? 'Black' : 'White');
	const ended = $derived(position !== null && 'Ended' in position.status);
	const opponentTurn = $derived(hunter ? m.lab_game_hunter_turn() : m.lab_game_friend_turn());
	const ownTurn = $derived(position?.activeSeat === game.seat);
	const showOffers = $derived(!!turn && (turn.phase !== 'AwaitingSecondRoll' || ended));
	const direct = $derived(!!game.branches && ownTurn);
	const drafting = $derived(direct && game.draft.length > 0);
	const blocked = $derived(direct && !game.branches?.some((b) => b.moves.length) && !drafting);
	const finish = $derived(game.finishedBranch);
	const nextPieces = $derived([
		...new Set(
			game.branches?.flatMap((b) =>
				b.moves.length ? diceIn(b.dfen).map((die) => names[die]) : [],
			),
		),
	]);
	function choiceTitle() {
		if (!direct) return ownTurn ? m.lab_game_choice() : opponentTurn;
		if (drafting && game.pending) return m.lab_game_confirming();
		if (blocked) return m.lab_game_pass_title();
		if (!drafting) return m.lab_game_move_piece();
		if (game.canFinish) return m.lab_game_short();
		if (nextPieces.length === 2)
			return m.lab_game_or({ first: nextPieces[0], second: nextPieces[1] });
		if (nextPieces.length === 1) return m.lab_game_play_next({ piece: nextPieces[0] });
		return m.lab_game_continue();
	}
	function choiceHint() {
		if (!direct) return m.lab_game_choice_description();
		if (drafting && game.pending) return m.lab_game_sending();
		if (blocked) return m.lab_game_pass_hint();
		if (!drafting) return m.lab_game_direct();
		return game.canFinish && finish
			? m.lab_game_short_hint({ piece: nextPieces[0], number: finish.index + 1 })
			: m.lab_game_follow();
	}
	const phaseTitle = $derived(
		turn?.phase === 'AwaitingPlayers'
			? m.lab_game_waiting()
			: turn?.phase === 'AwaitingFirstRoll'
				? game.rollingDice
					? m.lab_game_rolling_dice()
					: m.lab_game_roll_dice()
				: turn?.phase === 'AwaitingSecondRoll'
					? game.rollingDice || !ownTurn
						? m.lab_game_rolling_dice()
						: m.lab_game_finish_roll()
					: turn?.phase === 'AwaitingPairChoice'
						? choiceTitle()
						: turn?.phase === 'PlayingSelectedPair'
							? m.lab_game_play()
							: m.lab_game_finished(),
	);
	const equal = $derived(
		!!turn &&
			turn.offers.length === 2 &&
			[...turn.offers[0]].sort().join() === [...turn.offers[1]].sort().join(),
	);
	const announcement = $derived(
		step
			? hunterCaption
			: turn
				? `${ownTurn ? m.lab_game_your_turn() : opponentTurn}. ${phaseTitle}. ${showOffers ? turn.offers.map((_, index) => pairLabel(index)).join('. ') : ''} ${turn.selectedPairIndex !== null ? m.lab_game_selected_announcement({ number: turn.selectedPairIndex + 1 }) : ''} ${game.lastPass ?? ''}`
				: m.lab_game_loading(),
	);
	$effect(() => {
		const focusPhase = phase;
		if (!ownTurn || !game.connected || game.pending || game.rollingDice) return;
		void tick().then(() => {
			if (phase !== focusPhase || !game.connected || game.pending || game.rollingDice) return;
			if (
				focusPhase === 'PlayingSelectedPair' ||
				(focusPhase === 'AwaitingPairChoice' && game.canMove)
			)
				board?.focusBoard();
			else
				controls?.querySelector<HTMLButtonElement>('[data-stage-action]:not(:disabled)')?.focus();
		});
	});
	function pairLabel(index: number): string {
		const pair = turn?.offers[index];
		return m.lab_game_pair_label({
			number: index + 1,
			pieces: pair ? m.lab_game_and({ first: names[pair[0]], second: names[pair[1]] }) : '',
		});
	}
	async function confirmResign() {
		resigning = true;
		await tick();
		resignPanel?.querySelector('button')?.focus();
	}
	function cancelResign() {
		resigning = false;
		resignButton?.focus();
	}
	function resultLabel(): string {
		if (!position || !('Ended' in position.status)) return '';
		const over = position.status.Ended.over;
		return 'Draw' in over.result
			? m.lab_game_draw_result()
			: m.lab_game_win_result({
					score: over.result.Win.side === 'White' ? '1 — 0' : '0 — 1',
					color: colorName(over.result.Win.side),
				});
	}
</script>

{#if position && turn}
	<div class="lab-sr">
		<h1>{ended ? m.lab_game_finished() : m.lab_game_title()}</h1>
		<span>
			{ended
				? m.lab_game_unrated()
				: turn.phase === 'PlayingSelectedPair'
					? m.lab_game_to_move({ color: colorName(position.activeSeat) })
					: m.lab_game_to_act({ color: colorName(position.activeSeat) })}
		</span>
	</div>
	{#if !game.connected && !ended && !step}<div class="lab-alert lab-game-notice" role="status">
			{m.lab_game_reconnect()}
		</div>{/if}
	{#if game.error}<div class="lab-alert lab-game-notice" role="alert">{game.error}</div>{/if}
	{#if game.lastPass && !step}<p class="lab-pass-notice" role="status">{game.lastPass}</p>{/if}
	<div class="lab-game-grid" class:lab-direct={direct}>
		<section class="lab-game-board-column" aria-label={m.lab_game_board_clocks()}>
			<div class="lab-player">
				<img
					class="lab-player-mark"
					src={otherSeat === 'White' ? '/pieces/cburnett/wK.svg' : '/pieces/cburnett/bK.svg'}
					alt=""
				/>
				<div>
					<p class="lab-seat-name">
						{hunter
							? m.lab_game_hunter_color({ color: colorName(otherSeat) })
							: m.lab_game_friend_color({ color: colorName(otherSeat) })}
					</p>
					<p class="lab-seat-status">
						{ended
							? m.lab_game_finished()
							: position.activeSeat === otherSeat
								? hunter
									? opponentTurn
									: m.lab_game_clock_running()
								: m.lab_game_wait()}
					</p>
				</div>
				<span
					class="lab-clock"
					class:lab-clock-active={!ended &&
						position.activeSeat === otherSeat &&
						turn.phase !== 'AwaitingPlayers'}
					aria-label={m.laboratory_clock_label({ color: colorName(otherSeat) })}
				>
					{clock(otherSeat)}
				</span>
			</div>
			<LaboratoryPlayBoard
				dfen={step?.dfen ?? game.boardDfen}
				bind:source
				lastMove={step?.moves.at(-1) ?? game.draft.at(-1)}
				seat={game.seat}
				moves={game.moves}
				disabled={!game.canMove}
				onmove={(uci) => game.move(uci)}
				bind:this={board}
			/>
			<div class="lab-player">
				<img
					class="lab-player-mark"
					src={game.seat === 'White' ? '/pieces/cburnett/wK.svg' : '/pieces/cburnett/bK.svg'}
					alt=""
				/>
				<div>
					<p class="lab-seat-name">{m.lab_game_you_color({ color: colorName(game.seat) })}</p>
					<p class="lab-seat-status">
						{ended
							? m.lab_game_finished()
							: game.connected
								? ownTurn
									? m.lab_game_your_turn()
									: opponentTurn
								: m.lab_game_reconnecting()}
					</p>
				</div>
				<span
					class="lab-clock"
					class:lab-clock-active={!ended && ownTurn && turn.phase !== 'AwaitingPlayers'}
					aria-label={m.laboratory_clock_label({ color: colorName(game.seat) })}
				>
					{clock(game.seat)}
				</span>
			</div>
		</section>
		<aside class="lab-game-rail" aria-label={m.lab_game_controls()} bind:this={controls}>
			<section class="lab-action-panel" aria-busy={game.pending}>
				<div class="lab-action-head" class:lab-action-active={ownTurn && !ended}>
					<span>
						{ended
							? m.lab_game_result()
							: ownTurn
								? m.lab_game_your_turn()
								: m.lab_game_to_move({ color: colorName(otherSeat) })}
					</span><span>
						{game.rollingDice
							? m.lab_game_rolling_dice()
							: game.pending
								? m.lab_game_confirming()
								: m.lab_game_two_pairs()}
					</span>
				</div>
				<h2>
					{step ? hunterCaption : ended ? resultLabel() : !ownTurn ? opponentTurn : phaseTitle}
				</h2>
				{#if ended}
					<p class="lab-action-description">
						{m.lab_game_result_description({
							reason: 'Ended' in position.status ? position.status.Ended.over.termination : '',
						})}
					</p>
				{:else if turn.phase === 'AwaitingPlayers'}
					<p class="lab-action-description">
						{m.lab_game_wait_description()}
					</p>
				{:else if step}
					<p class="lab-action-description lab-hunter-moves" role="status">
						{step.moves.length
							? step.moves.map((move) => move.slice(0, 2) + '–' + move.slice(2)).join(' · ')
							: pairLabel(step.pair)}
					</p>
				{:else if !ownTurn && hunter}
					<p class="lab-action-description">
						{turn.phase === 'AwaitingPairChoice'
							? m.lab_game_hunter_choice()
							: m.lab_game_hunter_roll()}
					</p>
				{:else if !ownTurn}
					<p class="lab-action-description">
						{turn.phase === 'AwaitingPairChoice'
							? m.lab_game_friend_choice()
							: turn.phase === 'PlayingSelectedPair'
								? m.lab_game_friend_play()
								: m.lab_game_friend_roll()}
					</p>
				{:else if turn.phase === 'AwaitingFirstRoll'}
					<p class="lab-action-description">
						{m.lab_game_first_description()}
					</p>
				{:else if turn.phase === 'AwaitingSecondRoll'}
					<p class="lab-action-description">
						{game.rollingDice ? m.lab_game_first_description() : m.lab_game_second_description()}
					</p>
				{:else if turn.phase === 'AwaitingPairChoice'}
					<p class="lab-action-description">
						{choiceHint()}
						{equal ? m.lab_game_equal() : ''}
					</p>
				{:else if turn.phase === 'PlayingSelectedPair'}
					<p class="lab-action-description lab-play-description">
						{m.lab_game_play_description()}
					</p>
				{/if}
				{#if showOffers && turn.offers.length}
					<div
						class="lab-pair-cards"
						class:lab-pair-cards-playing={turn.phase === 'PlayingSelectedPair'}
						aria-label={m.lab_game_pairs()}
					>
						{#each turn.offers as pair, index (index)}
							{@const chosen = selectedPair === index}
							{@const selectable = turn.phase === 'AwaitingPairChoice' && game.canAct && !drafting}
							{@const branch = game.branches?.find((b) => b.index === index)}
							{@const remaining =
								drafting && branch?.moves.length ? diceIn(branch.dfen)[0] : undefined}
							{@const matches =
								direct &&
								branch &&
								(drafting || source) &&
								(!source || branch.moves.some((move) => move.startsWith(source!)))}
							{@const excluded = drafting && !branch}
							{@const unplayable =
								turn.phase === 'AwaitingPairChoice' &&
								!drafting &&
								ownTurn &&
								game.offerPlayable(index as PairIndex) === false}
							<button
								type="button"
								class="lab-pair-card"
								class:lab-pair-chosen={chosen}
								class:lab-pair-highlight={matches}
								class:lab-pair-discarded={(selectedPair != null && !chosen) || excluded}
								class:lab-pair-blocked={unplayable}
								aria-label={pairLabel(index)}
								aria-describedby={`lab-pair-state-${index}`}
								aria-pressed={chosen}
								disabled={!selectable}
								data-stage-action={selectable ? '' : undefined}
								onclick={() => game.choosePair(index as PairIndex)}
							>
								<span class="lab-pair-caption">
									{m.lab_game_pair({ number: index + 1 })}<span aria-hidden="true">
										{chosen ? '✓' : matches ? '●' : ''}
									</span>
								</span>
								<span class="lab-pair-dice" aria-hidden="true">
									{#each pair as die, dieIndex (dieIndex)}<span
											class="lab-die"
											class:lab-die-spent={drafting &&
												branch &&
												(remaining === undefined ||
													pair.lastIndexOf(remaining as typeof die) !== dieIndex)}
										>
											<img
												src={`/pieces/cburnett/${position.activeSeat === 'White' ? 'w' : 'b'}${pieceLetters[die]}.svg`}
												alt=""
											/>
										</span>{/each}
								</span>
								<span
									class="lab-pair-state"
									class:lab-pair-warning={unplayable}
									id={`lab-pair-state-${index}`}
								>
									{#if unplayable}{m.lab_game_no_moves()}
									{:else if step}{m.lab_game_and({ first: names[pair[0]], second: names[pair[1]] })}
									{:else if chosen}{m.lab_game_locked()}
									{:else if turn.selectedPairIndex !== null}{m.lab_game_not_selected()}
									{:else if !ownTurn || ended}{m.lab_game_and({
											first: names[pair[0]],
											second: names[pair[1]],
										})}
									{:else if excluded}{m.lab_game_excluded()}
									{:else if remaining}{m.lab_game_next({ piece: names[remaining] })}
									{:else if drafting}{m.lab_game_ready()}
									{:else if matches}{m.lab_game_matches()}
									{:else}{m.lab_game_whole()}{/if}
								</span>
							</button>
						{/each}
						{#if turn.offers.length === 1}<div
								class="lab-pair-placeholder"
								aria-label={m.lab_game_second_missing()}
							>
								<span>{m.lab_game_pair({ number: 2 })}</span><span aria-hidden="true">
									? + ?
								</span><span>{m.lab_game_not_rolled()}</span>
							</div>{/if}
					</div>
				{/if}
				{#if turn.phase === 'AwaitingFirstRoll' && ownTurn}<button
						type="button"
						class="lab-primary"
						data-stage-action
						disabled={!game.canAct || game.rollingDice}
						onclick={() => {
							if (game.canAct && !game.rollingDice) game.rollDice();
						}}
					>
						{game.rollingDice ? m.lab_game_rolling_dice() : m.lab_game_roll_dice()}
						<span aria-hidden="true">↗</span>
					</button>{/if}
				{#if turn.phase === 'AwaitingSecondRoll' && ownTurn}<button
						type="button"
						class="lab-primary"
						data-stage-action
						disabled={!game.canAct || game.rollingDice}
						onclick={() => {
							if (game.canAct && !game.rollingDice) game.rollDice();
						}}
					>
						{game.rollingDice ? m.lab_game_rolling_dice() : m.lab_game_finish_roll()}
						<span aria-hidden="true">↗</span>
					</button>{/if}
				{#if drafting}
					<div class="lab-direct-draft">
						<span>
							{game.draft.map((move) => move.slice(0, 2) + '–' + move.slice(2)).join(' · ')}
						</span>
						{#if game.pending}
							<span role="status">{m.lab_game_confirming()}</span>
						{:else}
							<button
								type="button"
								class="lab-text-button lab-undo"
								disabled={!game.canMove}
								onclick={async () => {
									game.undoMove();
									await tick();
									board?.focusBoard();
								}}
							>
								<span aria-hidden="true">↶</span>
								{m.lab_game_undo()}
							</button>
							{#if game.canFinish && finish}
								<button
									type="button"
									class="lab-primary lab-finish"
									onclick={() => game.finishTurn()}
									aria-describedby="finish-hint"
								>
									{m.lab_game_finish()}
								</button>
								<span class="lab-sr" id="finish-hint">
									{m.lab_game_finish_pair({ number: finish.index + 1 })}
								</span>
							{/if}
						{/if}
					</div>
				{:else if turn.phase === 'AwaitingPairChoice' && game.pending}
					<p class="lab-choice-status" role="status">{m.lab_game_choosing()}</p>
				{/if}
				{#if turn.phase === 'PlayingSelectedPair'}
					<div class="lab-selected-summary">
						<span class="lab-selected-pair-name lab-sr">{pairLabel(turn.selectedPairIndex!)}</span>
						{#if game.remainingDice.length}<span
								class="lab-remaining-dice"
								role="img"
								aria-label={game.remainingDice.map((die) => names[die]).join(', ')}
							>
								{#each game.remainingDice as die, dieIndex (dieIndex)}<span class="lab-die">
										<img
											src={`/pieces/cburnett/${position.activeSeat === 'White' ? 'w' : 'b'}${pieceLetters[die]}.svg`}
											alt=""
										/>
									</span>{/each}
							</span>{/if}
						<span class="lab-selected-text">
							{m.lab_game_remaining({
								number: turn.selectedPairIndex! + 1,
								count: game.remainingDice.length,
							})}
						</span>
						{#if game.pending && game.complete}<span class="lab-pending-status" role="status">
								{m.lab_game_sending()}
							</span>{/if}
					</div>
					{#if ownTurn}<div class="lab-draft-moves" aria-label={m.lab_game_draft()}>
							{#each game.draft as move, index (index)}<span>
									{move.slice(0, 2)}–{move.slice(2)}{move.length > 4 ? ` (${move[4]})` : ''}
								</span>{/each}
						</div>
					{/if}
				{/if}
			</section>
			{#if !ended && turn.phase !== 'AwaitingPlayers'}
				{#if position.drawOffer?.pending && ownTurn}<section
						class="lab-draw-response"
						aria-label={m.lab_game_draw_offer()}
					>
						<p>{m.lab_game_draw_description()}</p>
						<div class="lab-turn-actions">
							<button
								type="button"
								class="lab-secondary"
								disabled={!game.canAct}
								onclick={() => game.respondDraw(false)}
							>
								{m.lab_game_decline()}
							</button><button
								type="button"
								class="lab-secondary"
								disabled={!game.canAct}
								onclick={() => game.respondDraw(true)}
							>
								{m.lab_game_accept_draw()}
							</button>
						</div>
					</section>{/if}
				<div class="lab-game-secondary">
					{#if !hunter}<label class="lab-draw-checkbox">
							<input
								type="checkbox"
								checked={game.drawArmed}
								disabled={!game.canAct || position.mayOfferDraw === false}
								onchange={(event) => game.armDraw(event.currentTarget.checked)}
							/>
							{m.lab_game_offer_draw()}
						</label>{/if}<button
						type="button"
						class="lab-text-button"
						bind:this={resignButton}
						disabled={!game.connected || game.pending || !!step}
						onclick={confirmResign}
					>
						{m.lab_game_resign()}
					</button>
				</div>
				{#if resigning}<div
						class="lab-resign-confirm"
						role="group"
						aria-label={m.lab_game_confirm_resign()}
						bind:this={resignPanel}
					>
						<p>{m.lab_game_resign_question()}</p>
						<div class="lab-turn-actions">
							<button
								type="button"
								class="lab-secondary"
								onclick={cancelResign}
								onkeydown={(event) => {
									if (event.key === 'Escape') cancelResign();
								}}
							>
								{m.lab_game_keep_playing()}
							</button><button
								type="button"
								class="lab-secondary"
								disabled={!game.connected || game.pending || !!step}
								onkeydown={(event) => {
									if (event.key === 'Escape') cancelResign();
								}}
								onclick={() => {
									resigning = false;
									game.resign();
								}}
							>
								{m.lab_game_confirm_resign()}
							</button>
						</div>
					</div>{/if}
			{/if}
		</aside>
	</div>
	<div class="lab-sr" role="status" aria-live="polite">{announcement}</div>
{/if}
