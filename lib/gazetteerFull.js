// A wider India place index used only by the major-event lane (majorLane.js).
//
// gazetteer.js deliberately keeps only towns of 20,000+ (150,000+ for a
// single-word match) so ordinary English words don't collide with village
// names. That is right for everyday headlines, but major events happen in
// small places: Balasore, Wayanad, Hathras, Pahalgam, Morbi and Pulwama all
// fall below that bar. In a test over 18 real events the standard gazetteer
// located the right place for about 10; this index located 16.
//
// It adds populated places of MIN_POPULATION+ and every district (ADM2),
// from GeoNames' India dump. The raw file has ~660k rows, mostly villages
// with no population, so this keeps ~7,000 names (~350 KB). The major lane
// additionally requires a place to recur across several headlines, which is
// what keeps collisions with ordinary words in check.
//
// Building it means downloading and unzipping a ~15 MB file, so like the
// main gazetteer it is cached in KV and only rebuilt on a cache miss.

const AdmZip = require('adm-zip');
const { kv } = require('./kv');
const gazetteer = require('./gazetteer');
const { fetchWithTimeout } = require('./netUtil');

const IN_URL = 'https://download.geonames.org/export/dump/IN.zip';
const USER_AGENT = 'LocaleGame/1.0 (educational geo-guessing game)';
const CACHE_KEY = 'gazetteer:v1:major-places';
const CACHE_TTL_SECONDS = 180 * 24 * 60 * 60;
const MIN_POPULATION = 2000;
const DOWNLOAD_TIMEOUT_MS = 25000;

let index = null; // Map<lowercase name, [name, lat, lng, admin1Code, population]>
let ready = null;

async function build() {
  const res = await fetchWithTimeout(IN_URL, { headers: { 'User-Agent': USER_AGENT } }, DOWNLOAD_TIMEOUT_MS);
  if (!res.ok) throw new Error(`${IN_URL} responded ${res.status}`);
  const zip = new AdmZip(Buffer.from(await res.arrayBuffer()));
  const entry = zip.getEntries().find(e => e.entryName === 'IN.txt');
  if (!entry) throw new Error('IN.txt missing from IN.zip');
  const text = entry.getData().toString('utf8');

  const built = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    // geonameid, name, asciiname, alternatenames, lat, lng, featureClass,
    // featureCode, countryCode, cc2, admin1Code, admin2Code, admin3Code,
    // admin4Code, population, ...
    const cols = line.split('\t');
    const [, name, asciiname, , lat, lng, featureClass, featureCode, , , admin1Code, , , , population] = cols;
    const isDistrict = featureCode === 'ADM2';
    if (featureClass !== 'P' && !isDistrict) continue;
    const pop = Number(population) || 0;
    if (!isDistrict && pop < MIN_POPULATION) continue;

    const record = [asciiname || name, parseFloat(lat), parseFloat(lng), admin1Code, pop];
    for (const n of new Set([name, asciiname])) {
      const key = (n || '').trim().toLowerCase();
      if (key.length < 3) continue;
      const existing = built.get(key);
      if (!existing || existing[4] < pop) built.set(key, record);
    }
  }
  return built;
}

async function loadFromCache() {
  try {
    const raw = await kv.get(CACHE_KEY);
    return raw ? new Map(raw) : null;
  } catch (e) {
    console.error('[gazetteerFull] cache read failed:', e.message);
    return null;
  }
}

async function saveToCache(built) {
  try {
    await kv.set(CACHE_KEY, [...built.entries()], { ex: CACHE_TTL_SECONDS });
  } catch (e) {
    console.error('[gazetteerFull] cache write failed (non-fatal):', e.message);
  }
}

function load() {
  if (ready) return ready;
  ready = (async () => {
    const cached = await loadFromCache();
    if (cached) {
      index = cached;
      return true;
    }
    const built = await build();
    index = built;
    await saveToCache(built);
    console.log(`[gazetteerFull] built from GeoNames: ${index.size} names`);
    return true;
  })().catch(e => {
    console.error('[gazetteerFull] unavailable:', e.message);
    ready = null; // let a later call try again
    return false;
  });
  return ready;
}

// Resolves true once the index is usable, or false if it isn't within
// `timeoutMs`. A build that overruns keeps running and still lands in the
// cache, so the lane is skipped for one day instead of failing every day.
function init(timeoutMs) {
  return Promise.race([load(), new Promise(r => setTimeout(() => r(false), timeoutMs))]);
}

// Looks up a candidate place phrase. Returns { matchedText, place, name,
// lat, lng, state, population } or null.
function lookup(candidate) {
  if (!index) return null;
  const hit = index.get(candidate.trim().toLowerCase());
  if (!hit) return null;
  const [name, lat, lng, admin1Code, population] = hit;
  const state = gazetteer.stateName(`IN.${admin1Code}`);
  return {
    matchedText: candidate,
    place: state && state !== name ? `${name}, ${state}` : name,
    name,
    state,
    lat,
    lng,
    population,
  };
}

module.exports = { init, lookup };
