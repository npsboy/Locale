// Asks the Jev decision model (the same one contentFilter.js uses) whether a
// headline reports a major incident. Used only by the major-event lane.
//
// One call asks several typed questions about a headline:
//   major     — is it a NEW, clearly major incident in India (or its follow-up)?
//   magnitude — how big is it, on a 0-4 scale (used to rank rival candidates)
//   reject    — the usual excluded categories, relaxed for this lane (below)
//   onSite    — only for Delhi / J&K: did it happen there, or is the place just
//               standing in for the national government or courts?
//
// The criteria carry worked examples because without them the model rates
// anything with ~6+ deaths as "major" (a 6-dead bus crash scored 0.89). With
// them that drops to ~0.02 while real mass-casualty events stay high. The
// examples are drawn from events other than the ones used to evaluate this.
// They also define where the line sits ("any terror attack, or roughly 20+
// dead") — edit MAJOR_TRUE / MAJOR_FALSE / MAGNITUDE_LEVELS to move it.
//
// Failures return null and the caller treats the headline as unusable: this
// lane is allowed to miss a story, never to guess.

const { REJECT_CATEGORIES, DECISIONS_URL, JEV_MODEL } = require('./contentFilter');
const { fetchWithTimeout } = require('./netUtil');

const CALL_TIMEOUT_MS = 4000;

const MAJOR_TRUE =
  'A fresh, high-impact incident in India of national importance, happening now or within the last few days, ' +
  'including its follow-up coverage (rescue, death toll, arrests, investigation, official reaction). Typical ' +
  'examples: "Gunmen storm hotel and railway station, dozens killed"; "Terror attack on security convoy kills 40 ' +
  'personnel"; "Train collision leaves 60 dead, hundreds injured"; "Stampede at railway station kills 18"; ' +
  '"Floods and landslides sweep away villages, hundreds missing"; "Hospital fire kills 10 newborns"; "Tunnel ' +
  'collapse traps 41 workers, nationwide rescue effort"; "Serial bomb blasts rock the city".';

const MAJOR_FALSE =
  'Anything else. Typical examples that are NOT major: "Bus falls into gorge, 6 dead"; "Cylinder blast at home ' +
  'kills 3"; "Truck hits auto, 4 killed"; "Wall collapses, two labourers dead"; "Fire at godown, no casualties"; ' +
  '"Lightning kills 5 in village"; "Boat capsizes, 3 missing"; also retrospectives, anniversaries and memorials, ' +
  'court cases or convictions about past incidents, films, series or books, mock drills, hoaxes and threats, ' +
  'weather alerts without an actual incident, sports or stock-market wording, events outside India, and routine ' +
  'or small-scale incidents.';

const MAGNITUDE_LEVELS = [
  'Routine news, or no incident at all',
  'A local incident with a few casualties (up to about 5 dead) or limited impact, e.g. "Cylinder blast kills 3", "Truck hits auto, 4 killed"',
  'A serious incident with roughly 6 to 15 dead, regional news, e.g. "Bus falls into gorge, 6 dead", "Building collapse kills 12"',
  'A major disaster or attack with a few dozen dead, or any terror attack, covered nationally, e.g. "Stampede at station kills 18", "Hospital fire kills 10 newborns"',
  'A catastrophic national tragedy with many dozens to hundreds dead or of historic scale, e.g. "Serial blasts rock Mumbai", "Floods leave hundreds missing"',
];

// The everyday reject list minus "a child as the victim ...": a child being
// among the dead in a disaster is part of the story, not a reason to skip it.
// In its place, anything excessively graphic is disqualified.
const REJECT_FOR_MAJOR =
  `The headline is about: ${REJECT_CATEGORIES.filter(c => !c.startsWith('a child as the victim')).join('; ')}; ` +
  'or the headline is itself excessively graphic or gory (gruesome descriptions of bodies, mutilation, severed ' +
  'limbs or charred remains, shocking imagery). Note: a child being among the dead or injured in an accident or ' +
  'attack is NOT a reason to reject.';

function questions(restricted) {
  const q = {
    major: {
      type: 'noul',
      instructions:
        'Does this headline report a NEW, currently unfolding major incident in India, or its immediate follow-up ' +
        'coverage? Be conservative: only clearly major events qualify.',
      criteria: { true: MAJOR_TRUE, false: MAJOR_FALSE },
    },
    magnitude: {
      type: 'score',
      instructions: 'How large and nationally significant is the incident this headline reports?',
      criteria: MAGNITUDE_LEVELS,
    },
    reject: {
      type: 'noul',
      instructions: 'Should this news headline be rejected for belonging to one of the excluded categories?',
      criteria: { true: REJECT_FOR_MAJOR, false: 'None of the excluded categories apply.' },
    },
  };
  if (restricted) {
    q.onSite = {
      type: 'noul',
      instructions:
        'Did the event in this headline physically happen in, or directly affect people in, the named place — as ' +
        'opposed to the place merely standing in for the national government, courts, parliament or ministries?',
      criteria: {
        true: 'The event itself took place in that place or directly affects its residents (e.g. a blast, fire, flood, crime, accident or local civic matter there).',
        false: 'The place is only the seat of national institutions (government, Supreme Court, Parliament, central agencies, political parties) and the story is really about national politics, policy or law.',
      },
    };
  }
  return q;
}

function enabled() {
  return Boolean(process.env.OPENROUTER_API_KEY);
}

// Returns { major, magnitude, reject, onSite } or null if the call failed.
// `place` is sent (and onSite asked) only when `restricted`.
async function judgeHeadline({ title, source, place, restricted }) {
  try {
    const state = { headline: title, source };
    if (restricted) state.place = place;
    const res = await fetchWithTimeout(DECISIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: JEV_MODEL, state, questions: questions(restricted) }),
    }, CALL_TIMEOUT_MS);
    if (!res.ok) {
      console.warn(`[majorDecision] Jev call failed with status ${res.status}`);
      return null;
    }
    const a = (await res.json()).answers || {};
    if (typeof a.major?.noul !== 'number' || typeof a.magnitude?.score !== 'number' || typeof a.reject?.noul !== 'number') {
      console.warn('[majorDecision] Jev response missing an expected answer');
      return null;
    }
    return {
      major: a.major.noul,
      magnitude: a.magnitude.score,
      reject: a.reject.noul,
      onSite: restricted && typeof a.onSite?.noul === 'number' ? a.onSite.noul : null,
    };
  } catch (e) {
    console.warn(`[majorDecision] Jev call errored: ${e.message}`);
    return null;
  }
}

module.exports = { judgeHeadline, enabled };
