# Choice rooms on Cloudflare Workers

The local build serves the existing browser client and the laboratory v1 API at
[http://127.0.0.1:8791](http://127.0.0.1:8791). It runs locally in workerd. It requires the
root development dependencies, no cloud login and no external database.

## Play

After the root development setup, run:

```sh
mise exec -- npm run preview:rooms
```

Open the loopback address, create a game, open the invitation in a second browser profile on the
same computer, accept it and open the creator's board. Use the exact IP address and port in the
link. Invitation fragments grant access to one seat. Keep them out of logs and reports.

This command rebuilds the dedicated `choice-rooms` mode before preview because Cloudflare builds
share an output directory. Stop the process with Ctrl+C. Local Durable Object state under
`.cloudflare/state/` survives restarts. Treat that directory as private. Only use synthetic games.
The Worker rejects other origins, has no private API binding and has no domain or public preview.
Do not deploy the local build or reuse its output for any other mode.

## Hunter games

The `choice-rooms` build at the exact loopback origin requires a separate Hunter Choice
checkout for bot games. In that checkout, install its pinned tools with `mise install`
and run `mise run bridge` in a second terminal. Leave the bridge running on port 8792
alongside the preview. Choose your color and
press the button to enter an unrated game without a clock. The bridge creates the room,
joins the opposite seat and returns only the human seat and the room commitment. The
ordinary invite flow remains available when the bridge is offline. At the end of a game,
playing again creates a fresh room with colors reversed.

For hosted rooms, set `CHOICE_HUNTER_SHA256` when building to enable **Play against Hunter**.
The value is the lowercase SHA-256 digest of the agent's random 64-character hexadecimal
bearer key, excluding its trailing newline. Keep the key on the agent host. Release the
matching `HUNTER_SHA256` text binding and client assets together. Omit the build variable
to disable hosted Hunter. Never put the key in client settings or a URL.

The agent opens an outbound WebSocket to `/games/hunter/agent`. Its handshake must send
`Origin` equal to `ROOM_ORIGIN` and the bearer key in the `Authorization` header. A named
object in the existing room namespace handles start requests only. It hands the agent
the opposite seat and releases the player's seat after the agent confirms joining.
Game traffic uses the regular room protocol. The lobby keeps no persistent seat records.

## Verify

With the preview running, use a second terminal:

```sh
mise exec -- npx playwright install chromium
mise exec -- npm run test:rooms
mise exec -- npm run check:rooms
mise exec -- npm test
```

The room tests use real HTTP and WebSocket traffic. The Chromium test plays both seats without
transport mocks. The ordinary unit suite also tests the game reducer with deterministic offers.
To check persistence manually, restart the preview during pair selection. Reopen both boards
within 30 seconds. The same two pairs must remain visible and playable.

## Choosing through the board

While both offers are open, the room publishes `lab.offerTrees` in offer order. The client follows
both trees through the same local draft. Finishing a path sends one `SubmitChoiceTurn` with
`pairIndex` and `moves`. The room checks the full path with the pinned engine before changing
state. One accepted command produces one transcript turn and one clock update. If either pair
can produce the identical complete path, the client uses the first matching index.

A blocked card remains a deliberate pass through `ChoosePair`. Explicit selection and older
clients still use `ChoosePair` followed by `SubmitTurn`. A resync clears an unsent draft and
restores the server's offers. No partial move is broadcast or stored.

## Design and limits

- Each server-generated game UUID addresses one SQLite-backed Durable Object. Its synchronous
  storage transaction commits the game, any completed turn and the seat-scoped retry receipt.
  Separate entries keep the growing transcript out of the hot state. No shared D1 index is needed.
- Sockets use hibernation and authenticate in the first frame. Attachments store only an
  authentication deadline or the validated seat. The room generates both pairs using the v1
  algorithm and validates complete turns through the pinned engine.
- One alarm tracks authentication, the five-minute join window, the running clock or two-minute
  idle deadline, 30-second reconnect grace and 30-day room retention. A successful rematch
  reserves one new room with swapped seats. Public exports omit capabilities and active seeds.
- Both client seeds are required. No spectator mode or missing-seed
  fallback is implemented. Timed games use absolute deadlines including process downtime.
  The room publishes full snapshots and uses one version per committed group. The Scala service
  can emit multiple versions per group. Account for those differences when comparing transcripts and timing.
- Review abuse limits, quotas and recovery before scaling up.
  The client currently polls every two seconds alongside WebSockets. Measure that traffic before
  estimating capacity. Existing deployment modes and databases remain independent.

## Hosted rooms

Build with `CHOICE_RELEASE_ORIGIN=https://choice.example.test npm run build:rooms:release`.
Replace the example with the operator-selected dedicated HTTPS origin. This mode binds the
browser and Worker to the same origin. It deploys no routes automatically. Inspect the built
Worker configuration and capture the entire output outside the checkout before another build.
Keep local preview stopped while generating a hosted build because they share static output.

For an authorized release, publish the bundled module with its matching static assets, headers,
runtime compatibility flags, ROOM_ORIGIN and the SQLite ChoiceRoom namespace. Keep workers.dev
and preview URLs off. Only create the namespace on first deployment and preserve it on upgrades.
Verify bindings and version before assigning the custom domain. Check /health, new invitations,
both WebSocket seats, reconnect, end of game and review. If acceptance fails, restore the previous
custom domain assignment. Preserve both stores. A routing change does not copy games between
stores. The older build:release mode targets the separate reference service.
