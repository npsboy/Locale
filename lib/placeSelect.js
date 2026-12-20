// Decides which place's story gets served, so the game doesn't keep landing
// on whichever cities file the most headlines.
//
// Picking a random *story* favours volume: Mumbai, Pune and Bengaluru
// each have 20-40 stories a day against 1-3 for most towns, so they win
// most draws even though the pipeline already keeps one story per place.
// Instead the place is chosen first, uniformly among places that haven't
// been used recently, and only then a story from that place.
//
//  - A place shown in the last PLACE_COOLDOWN_DAYS days is moved to the back
//    of the order (it can still be used if nothing else is left, so a quiet
//    news day never leaves generation with nothing to serve).
//  - A place in a state shown in the last STATE_COOLDOWN_DAYS days is made
//    STATE_PENALTY times as likely, so Thane or Nagpur don't just stand in
//    for Mumbai the next day.

const PLACE_COOLDOWN_DAYS = 7;
const STATE_COOLDOWN_DAYS = 3;
const STATE_PENALTY = 0.3;
const STORIES_PER_PLACE = 2; // the second is a fallback if the first one's article can't be fetched

// geo.place looks like "Mumbai, Maharashtra"; union territories such as
// "Chandigarh" have no state part.
function stateOf(place) {
  const i = place.lastIndexOf(', ');
  return i >= 0 ? place.slice(i + 2) : null;
}

// `recent` is [{ place, daysAgo }] for stories that were actually shown
// (daysAgo 1 = yesterday).
function buildCooldown(recent) {
  const blockedPlaces = new Set();
  const penalisedStates = new Set();
  for (const { place, daysAgo } of recent || []) {
    if (!place) continue;
    if (daysAgo <= PLACE_COOLDOWN_DAYS) blockedPlaces.add(place);
    const state = stateOf(place);
    if (state && daysAgo <= STATE_COOLDOWN_DAYS) penalisedStates.add(state);
  }
  return { blockedPlaces, penalisedStates };
}

function shuffle(arr, rng) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Weighted random order without replacement (Efraimidis-Spirakis): each
// entry gets the key rng()^(1/weight) and entries are sorted by it, so a
// weight of 0.3 makes an entry 0.3 times as likely to come early as a weight
// of 1 without ever excluding it.
function weightedOrder(entries, weightOf, rng) {
  return entries
    .map(e => ({ e, key: Math.pow(rng(), 1 / weightOf(e)) }))
    .sort((a, b) => b.key - a.key)
    .map(x => x.e);
}

// `located` is [{ geo: { place, ... }, ... }]. Returns the same candidates in
// the order they should be tried: one story per place first (places ordered
// uniformly at random, with the cooldowns applied), then each place's
// fallback story.
function orderCandidates(located, recent, rng = Math.random) {
  const { blockedPlaces, penalisedStates } = buildCooldown(recent);

  const byPlace = new Map();
  for (const c of located) {
    if (!byPlace.has(c.geo.place)) byPlace.set(c.geo.place, []);
    byPlace.get(c.geo.place).push(c);
  }

  const places = [...byPlace.keys()];
  const fresh = places.filter(p => !blockedPlaces.has(p));
  const cooling = places.filter(p => blockedPlaces.has(p));
  const weightOf = p => (penalisedStates.has(stateOf(p)) ? STATE_PENALTY : 1);
  const placeOrder = [
    ...weightedOrder(fresh, weightOf, rng),
    ...weightedOrder(cooling, weightOf, rng),
  ];

  const stories = new Map(placeOrder.map(p => [p, shuffle(byPlace.get(p), rng)]));
  const ordered = [];
  for (let round = 0; round < STORIES_PER_PLACE; round++) {
    for (const p of placeOrder) {
      const story = stories.get(p)[round];
      if (story) ordered.push(story);
    }
  }
  return ordered;
}

module.exports = {
  orderCandidates,
  buildCooldown,
  stateOf,
  PLACE_COOLDOWN_DAYS,
  STATE_COOLDOWN_DAYS,
  STATE_PENALTY,
};
