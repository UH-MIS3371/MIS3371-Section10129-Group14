"use strict";
// Scenario Mode in guest mode (frontend/guest.js) must play exactly like the real /api/games routes, and must never
// touch the network. The same requests go to both, in the same order, and every answer is compared.
// Run: cd aws/lambda && npm test
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");

// The server side: the real handler, with DynamoDB replaced by the in-memory stand-in from local-server.js
const { installFakeDynamoDB } = require("../local-server");
installFakeDynamoDB();
process.env.TABLE_NAME = "Trades-test";
process.env.ACCOUNTS_TABLE = "Accounts-test";
process.env.GAMES_TABLE = "Games-test";
process.env.AWS_REGION = "us-east-1";
const { handler } = require("../index");
const core = require("../backend/game-core");
const SCENARIOS = require("../backend/scenario-data.json");

// The guest side: a stand-in for sessionStorage, and a fetch that fails the test if guest mode ever uses it
const store = new Map();
globalThis.sessionStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k)
};
let networkCalls = 0;
globalThis.fetch = () => {
  networkCalls++;
  throw new Error("Guest mode must not use the network.");
};
const guest = require("../../../frontend/guest");
guest.setDelay(0);
guest.useGameData(core, SCENARIOS);

const PLAYER = { sub: "user-a", email: "a@example.com" };

async function server(method, path, body) {
  const gameId = (path.match(/^\/games\/([^/]+)/) || [])[1];
  const response = await handler({
    rawPath: "/api" + path,
    requestContext: { http: { method }, authorizer: { jwt: { claims: PLAYER } } },
    pathParameters: gameId ? { gameId } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.statusCode, body: response.body ? JSON.parse(response.body) : {} };
}

async function asGuest(method, path, body) {
  const response = await guestRespond("https://example.invalid/api" + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

// IDs, times and the owner are set by each side for itself; everything else must match exactly
function comparable(res) {
  if (!res.body.game) return res;
  const { gameId, createdAt, updatedAt, ownerId, ownerEmail, ownerName, ...game } = res.body.game;
  return { ...res, body: { ...res.body, game } };
}

// Sends the same request to both sides (with each side's own game ID) and checks the answers agree
async function both(method, path, games, body) {
  const s = await server(method, path.replace("{id}", games.server), body);
  const g = await asGuest(method, path.replace("{id}", games.guest), body);
  assert.deepStrictEqual(comparable(g), comparable(s), `${method} ${path} ${JSON.stringify(body)}`);
  return s.body.game;
}

test("a guest plays a whole scenario exactly like a signed-in player", async () => {
  store.clear(); guest.reset();
  const ids = {};
  const start = await server("POST", "/games", { scenarioId: "crisis-2008" });
  const startGuest = await asGuest("POST", "/games", { scenarioId: "crisis-2008" });
  assert.strictEqual(startGuest.status, 201);
  assert.deepStrictEqual(comparable(startGuest), comparable(start));
  ids.server = start.body.game.gameId;
  ids.guest = startGuest.body.game.gameId;

  let game = start.body.game;
  const act = (extra) => ({ requestId: crypto.randomUUID(), day: game.day, progress: 0.2, ...extra });

  game = await both("POST", "/games/{id}/orders", ids, act({ side: "Buy", symbol: "BAC", amountCents: 1000000 }));
  game = await both("POST", "/games/{id}/orders", ids, act({ side: "Short", symbol: "AIG", amountCents: 500000, progress: 0.4 }));
  await both("POST", "/games/{id}/orders", ids, act({ side: "Short", symbol: "BAC", amountCents: 100000 }));     // owns BAC: refused
  await both("POST", "/games/{id}/orders", ids, act({ side: "Buy", symbol: "BAC", amountCents: 999999999999 })); // not enough cash
  await both("POST", "/games/{id}/orders", ids, act({ side: "Hold", symbol: "BAC", amountCents: 100000 }));     // bad side
  await both("POST", "/games/{id}/orders", ids, act({ progress: 7 }));                                         // bad progress
  await both("POST", "/games/{id}/orders", ids, act({ day: game.day + 3 }));                                   // stale day
  await both("POST", "/games/{id}/orders", ids, { day: game.day, progress: 0.5, side: "Buy", symbol: "BAC", amountCents: 1000 }); // no requestId

  // A retried click (same requestId) is applied once
  const retry = act({ side: "Buy", symbol: "XOM", amountCents: 200000, progress: 0.5 });
  game = await both("POST", "/games/{id}/orders", ids, retry);
  game = await both("POST", "/games/{id}/orders", ids, retry);

  game = await both("POST", "/games/{id}/close", ids, act({ symbol: "BAC", part: 0.5, progress: 0.6 }));
  game = await both("POST", "/games/{id}/advance", ids, act({}));
  game = await both("POST", "/games/{id}/advance", ids, act({ untilDay: game.day + 10 }));
  game = await both("POST", "/games/{id}/close", ids, act({ symbol: "AIG", progress: 0.3 }));
  game = await both("GET", "/games/{id}", ids);

  // Play to the end; the finished game has a result, and nothing more can be traded
  game = await both("POST", "/games/{id}/advance", ids, act({ untilDay: 1e9 }));
  assert.strictEqual(game.status, "over");
  assert.ok(game.result && typeof game.result.mine === "number");
  await both("POST", "/games/{id}/orders", ids, act({ side: "Buy", symbol: "BAC", amountCents: 100000 }));
  await both("POST", "/games/{id}/advance", ids, act({}));
});

test("guest and server agree on bad game requests", async () => {
  store.clear(); guest.reset();
  const ids = { server: crypto.randomUUID(), guest: crypto.randomUUID() };
  await both("POST", "/games", ids, { scenarioId: "no-such-crisis" });
  await both("POST", "/games", ids, undefined);
  await both("GET", "/games/{id}", ids);
  await both("GET", "/games/not-a-uuid", ids);
  await both("POST", "/games/{id}/orders", ids, { requestId: crypto.randomUUID(), day: 0, progress: 0 });
  await both("DELETE", "/games/{id}", ids);
});

test("a guest's games count on their account, and guest mode never used the network", async () => {
  store.clear(); guest.reset();
  const started = await asGuest("POST", "/games", { scenarioId: "covid-2020" });
  const id = started.body.game.gameId;
  await asGuest("POST", `/games/${id}/advance`, { requestId: crypto.randomUUID(), day: started.body.game.day, untilDay: 1e9 });
  await asGuest("POST", "/games", { scenarioId: "meme-2021" });
  const me = await asGuest("GET", "/me");
  assert.strictEqual(me.body.stats.games, 2);
  assert.strictEqual(me.body.stats.finishedGames, 1);
  assert.ok(me.body.stats.stars >= 0);
  assert.strictEqual(networkCalls, 0);
});
