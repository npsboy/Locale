// The major-event lane: lets a genuinely major incident (a terror attack, a
// train crash, a stampede...) take the day's slot even when its place has been
// used recently. Without it the place cooldown in placeSelect.js would happily
// skip a Mumbai attack because Mumbai ran last week.
//
// The design follows what testing on 20 real past events showed:
//
//  1. TRIGGER — a regex of severity cues on individual headlines (CUES). The
//     obvious alternative, clustering headlines into events, fails on exactly
//     the events that matter: coverage of a major event has many different
//     angles (casualties, markets, politics, security alerts elsewhere), so
//     articles about one event are not similar to each other. In a synthetic
//     test a 20-article attack shattered into pieces of 1-5. Cues don't care:
//     19 of 20 real events tested had cue headlines (the exception was a
//     targeted shooting with no casualty wording), and on a normal day only
//     ~2.5% of headlines match.
//  2. PLACE — the headline's place must be found in the wider index
//     (gazetteerFull.js) and must recur across MIN_HEADLINES cue headlines from
//     MIN_OUTLETS outlets. Recurrence is what separates a real event from a
//     one-off or a name that merely collides with a village.
//  3. VERDICT — the decision model judges the best few headlines per place
//     (majorDecision.js). It can only confirm, never promote: it can't
//     recover an event the cues missed.
//
// False negatives are deliberately preferred to false positives, so every
// stage is conservative, and any failure or timeout returns null — the normal
// place-first lane then runs exactly as it would have. The one-pick-a-week cap
// lives in dispatchGen.js.

const gazetteerFull = require('./gazetteerFull');
const { judgeHeadline, enabled } = require('./majorDecision');
const { mapWithConcurrency } = require('./netUtil');

const CUES = /\b(death toll|massacre|stampede|crowd crush|crush(ed)? to death|terror(ist)?s?|gunmen|hostage|siege|derail\w*|earthquake|cyclone|tsunami|avalanche|landslides?|cloudburst|glacier\w* (burst|outburst)|flash floods?|floods?|collapse[ds]?|blasts?|explosions?|bombs?|bombing|ambush(ed)?|capsiz\w+|hooch|spurious liquor|illicit liquor|liquor tragedy|plane crash|air crash|aircraft crash|crash(es|ed)?|tragedy|mishap|blaze)\b|\b(\d{1,3})\s+(people\s+)?(dead|killed|die[ds]?|deaths|lives|injured|missing)\b|\b(dead|killed|dies|died|kills|killing|shot dead|gunned down)\b.*\b\d{2,}\b|\b(bodies|martyred)\b/i;

const MIN_HEADLINES = 3; // cue headlines that must name the same place...
const MIN_OUTLETS = 2; // ...from at least this many outlets
const MAX_CANDIDATES = 5; // places sent to the model
const HEADLINES_PER_CANDIDATE = 3; // best headlines judged per place; the event qualifies on its best one
const MAJOR_THRESHOLD = 0.5;
const REJECT_THRESHOLD = 0.5;
const ON_SITE_THRESHOLD = 0.5; // Delhi / J&K only
const GAZETTEER_WAIT_MS = 12000;
const MODEL_CONCURRENCY = 6;

// Capitalised words that appear in headlines and could collide with a place
// name in the index (states are not a point on the map; the rest are common).
const NOT_PLACES = new Set((
  'India Indian Bengal Uttar Pradesh Nadu Tamil Madhya Andhra Kashmir Jammu Himachal Arunachal Maharashtra ' +
  'Karnataka Kerala Gujarat Rajasthan Punjab Haryana Bihar Odisha Assam Manipur Meghalaya Tripura Mizoram ' +
  'Nagaland Sikkim Goa Telangana Jharkhand Chhattisgarh Uttarakhand Ladakh Chandigarh Puducherry Air Red Fort ' +
  'Army Court High Supreme Police Toll Death Baba Shah Modi Amit Express Train Metro Bridge Operation Pakistan ' +
  'Nepal Bangladesh Sri Lanka China Chinese'
).toLowerCase().split(' '));

function isRestricted(rec) {
  return /\bdelhi\b/i.test(rec.place) || rec.state === 'Jammu and Kashmir';
}

function publishedMs(item) {
  const t = Date.parse(item.pubDate || item['dc:date'] || item.published || '');
  return Number.isNaN(t) ? 0 : t;
}

// Up to n headlines, one per outlet first, newest first within that.
function pickHeadlines(hits, n) {
  const sorted = hits.slice().sort((a, b) => publishedMs(b.item) - publishedMs(a.item));
  const picked = [];
  const outlets = new Set();
  for (const h of sorted) {
    if (picked.length >= n) break;
    if (!outlets.has(h.source)) { outlets.add(h.source); picked.push(h); }
  }
  for (const h of sorted) {
    if (picked.length >= n) break;
    if (!picked.includes(h)) picked.push(h);
  }
  return picked;
}

// `items` are fresh feed items. Returns null, or
//   { place, lat, lng, headlines: [{ item, title, link, matchedText, major, magnitude }],
//     major, magnitude, headlineCount, outletCount }
// with `headlines` ordered best-first and already past the reject/on-site checks.
async function findMajorCandidate({ items, extractPlaceCandidates, decodeEntities, deadlineMs }) {
  if (!enabled()) return null; // the model is the veto; without it the lane stays off

  const hits = [];
  for (const item of items) {
    const title = decodeEntities(item.title || '').trim();
    if (title && CUES.test(title)) hits.push({ item, title, link: item.link, source: item._source });
  }
  if (hits.length < MIN_HEADLINES) return null;

  const wait = Math.min(GAZETTEER_WAIT_MS, deadlineMs - Date.now());
  if (wait <= 0 || !(await gazetteerFull.init(wait))) {
    console.warn('[major] place index not ready in time, skipping lane today');
    return null;
  }

  const groups = new Map(); // place -> { rec, hits: [{ ...hit, matchedText }] }
  for (const hit of hits) {
    const seen = new Set();
    for (const phrase of extractPlaceCandidates(hit.title)) {
      if (NOT_PLACES.has(phrase.toLowerCase())) continue;
      const rec = gazetteerFull.lookup(phrase);
      if (!rec || seen.has(rec.place)) continue;
      seen.add(rec.place);
      if (!groups.has(rec.place)) groups.set(rec.place, { rec, hits: [] });
      groups.get(rec.place).hits.push({ ...hit, matchedText: phrase });
    }
  }

  const candidates = [...groups.values()]
    .map(g => ({ ...g, outlets: new Set(g.hits.map(h => h.source)).size }))
    .filter(g => g.hits.length >= MIN_HEADLINES && g.outlets >= MIN_OUTLETS)
    .sort((a, b) => b.hits.length - a.hits.length)
    .slice(0, MAX_CANDIDATES);
  console.log(`[major] ${hits.length} cue headlines, ${candidates.length} places recur in ${MIN_HEADLINES}+ headlines from ${MIN_OUTLETS}+ outlets`);
  if (candidates.length === 0) return null;

  const tasks = [];
  for (const cand of candidates) {
    cand.restricted = isRestricted(cand.rec);
    cand.judged = [];
    for (const h of pickHeadlines(cand.hits, HEADLINES_PER_CANDIDATE)) tasks.push({ cand, h });
  }
  await mapWithConcurrency(tasks, MODEL_CONCURRENCY, async ({ cand, h }) => {
    if (Date.now() > deadlineMs) return;
    const verdict = await judgeHeadline({ title: h.title, source: h.source, place: cand.rec.place, restricted: cand.restricted });
    if (verdict) cand.judged.push({ h, verdict });
  });

  let best = null;
  for (const cand of candidates) {
    // A headline only counts if it passes the reject categories (relaxed for
    // this lane) and, for Delhi / J&K, is about the place itself.
    const usable = cand.judged.filter(({ verdict: v }) =>
      v.reject <= REJECT_THRESHOLD && (!cand.restricted || (v.onSite !== null && v.onSite >= ON_SITE_THRESHOLD)));
    const major = Math.max(0, ...usable.map(u => u.verdict.major));
    const magnitude = Math.max(0, ...usable.map(u => u.verdict.magnitude));
    const qualifies = major >= MAJOR_THRESHOLD;
    console.log(`[major] ${cand.rec.place}: ${cand.hits.length} headlines/${cand.outlets} outlets, judged ${cand.judged.length}, usable ${usable.length}, major=${major.toFixed(2)} magnitude=${magnitude.toFixed(2)}${cand.restricted ? ' (restricted)' : ''} -> ${qualifies ? 'QUALIFIES' : 'no'}`);
    if (!qualifies) continue;
    if (!best || magnitude > best.magnitude || (magnitude === best.magnitude && cand.hits.length > best.headlineCount)) {
      best = {
        place: cand.rec.place,
        lat: cand.rec.lat,
        lng: cand.rec.lng,
        headlines: usable
          .filter(u => u.verdict.major >= MAJOR_THRESHOLD)
          .sort((a, b) => b.verdict.major - a.verdict.major)
          .map(u => ({ item: u.h.item, title: u.h.title, link: u.h.link, matchedText: u.h.matchedText, major: u.verdict.major, magnitude: u.verdict.magnitude })),
        major,
        magnitude,
        headlineCount: cand.hits.length,
        outletCount: cand.outlets,
      };
    }
  }
  return best;
}

module.exports = { findMajorCandidate, CUES };
