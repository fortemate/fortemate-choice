import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';

const origin = 'http://127.0.0.1:8791';
const button = (page, name) => page.getByRole('button', { name, exact: true });

test(
	'two independent browsers play both colors through the real Worker and review the game',
	{ timeout: 45000 },
	async (t) => {
		const browser = await chromium.launch();
		t.after(() => browser.close());
		const white = await browser.newPage({ locale: 'en-US' });
		const black = await browser.newPage({ locale: 'en-US' });
		for (const page of [white, black]) page.setDefaultTimeout(5000);
		await white.goto(origin);
		await button(white, 'White').click();
		await button(white, 'Create a game').click();
		const invitation = new URL(await white.getByLabel('Invitation for your friend').inputValue());
		assert.equal(invitation.origin, origin);
		const url = origin + '/games/' + invitation.pathname.split('/').pop();
		await black.goto(invitation.href);
		await button(black, 'Join as Black').click();
		await white.getByRole('link', { name: 'Open my board' }).first().click();
		let completed = 0;
		for (const [player, other] of [
			[white, black],
			[black, white],
		]) {
			await button(player, 'Roll dice').click();
			await expect(other.locator('.lab-pair-card')).toHaveCount(2);
			if (!completed) await player.reload();
			const pair = player.getByRole('button', { name: /^Pair 1:/ });
			await expect(pair).toBeEnabled();
			const before = await (await fetch(url)).json();
			const trees = before.lab.offerTrees;
			assert.equal(trees.length, 2);
			// Prefer a two-step path so the first move must remain local even on an overlapping roll.
			const paths = trees.flatMap((tree) => Object.entries(tree));
			const path = paths.find(([, next]) => Object.keys(next).length) ?? paths[0];
			const moves = [];
			if (!path) {
				await pair.click();
			} else {
				await expect(player.getByRole('grid')).toHaveAttribute('aria-disabled', 'false');
				await expect(other.getByRole('grid')).toHaveAttribute('aria-disabled', 'true');
				const [first, next] = path;
				moves.push(first);
				if (Object.keys(next).length) moves.push(Object.keys(next)[0]);
				for (const move of moves) {
					for (const square of [move.slice(0, 2), move.slice(2, 4)]) {
						await player.getByRole('gridcell', { name: new RegExp('^' + square + ',') }).click();
					}
					if (move === first && moves.length === 2) {
						await expect(button(player, 'Undo')).toBeEnabled();
						assert.equal((await (await fetch(url)).json()).version, before.version);
					}
				}
			}
			await expect(button(other, 'Roll dice')).toBeEnabled();
			const record = await (await fetch(url + '/transcript')).json();
			assert.equal(record.turns.length, ++completed);
			assert.deepEqual(record.turns.at(-1).moves, moves);
			assert.equal((await (await fetch(url)).json()).version, before.version + 1);
			assert.equal(record.fairness, null);
		}
		await button(white, 'Resign').click();
		await button(white, 'Confirm resignation').click();
		await expect(button(black, 'Offer rematch')).toBeVisible();
		const record = await (await fetch(url + '/transcript')).json();
		assert.equal(record.completeness, 'complete');
		assert.equal(record.status.Ended.over.result.Win.side, 'Black');
	},
);
