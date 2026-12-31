// Search engine for the school snapshot: exact and approximate matching over EMIS
// codes, school names, and place names. No DOM and no Leaflet, so it runs under
// `node --test` (see dashboard/test/search.test.mjs).
//
// The index is built once from the dashboard payload (see sis/dashboard_data.py):
//
//   * every school gets a normalised name, its tokens, and the tokens of its
//     district / tehsil / markaz;
//   * school-name abbreviations are expanded, so "GGHS" is also searchable as
//     "govt girls high school";
//   * a token -> row postings map answers exact token lookups;
//   * a sorted vocabulary answers prefix lookups ("shahko" -> "SHAHKOT");
//   * a one-deletion map (SymSpell style) answers typo lookups ("attok" -> "ATTOCK")
//     without scanning all 38K names.

// School-name abbreviations used in the SIS base file. Expansion only *adds* words to
// a name's token set, so an ambiguous guess can never hide a school from an exact
// search — the abbreviation itself is always indexed too.
export const ABBREVIATIONS = {
  GPS: "GOVT PRIMARY SCHOOL",
  GGPS: "GOVT GIRLS PRIMARY SCHOOL",
  GHS: "GOVT HIGH SCHOOL",
  GGHS: "GOVT GIRLS HIGH SCHOOL",
  GHSS: "GOVT HIGHER SECONDARY SCHOOL",
  GGHSS: "GOVT GIRLS HIGHER SECONDARY SCHOOL",
  GES: "GOVT ELEMENTARY SCHOOL",
  GGES: "GOVT GIRLS ELEMENTARY SCHOOL",
  GMPS: "GOVT MODEL PRIMARY SCHOOL",
  GGMPS: "GOVT GIRLS MODEL PRIMARY SCHOOL",
  GMES: "GOVT MODEL ELEMENTARY SCHOOL",
  GGMES: "GOVT GIRLS MODEL ELEMENTARY SCHOOL",
  GMHS: "GOVT MODEL HIGH SCHOOL",
  GGMHS: "GOVT GIRLS MODEL HIGH SCHOOL",
  GMMS: "GOVT MODEL MIDDLE SCHOOL",
  GGCMS: "GOVT GIRLS COMPREHENSIVE MODEL SCHOOL",
  GGCMES: "GOVT GIRLS COMPREHENSIVE MODEL ELEMENTARY SCHOOL",
  GGCMHS: "GOVT GIRLS COMPREHENSIVE MODEL HIGH SCHOOL",
  GGCMPS: "GOVT GIRLS COMPREHENSIVE MODEL PRIMARY SCHOOL",
  GGCMMS: "GOVT GIRLS COMPREHENSIVE MODEL MIDDLE SCHOOL",
  GCMPS: "GOVT COMPREHENSIVE MODEL PRIMARY SCHOOL",
  GGCHS: "GOVT GIRLS CENTRAL HIGH SCHOOL",
  GBHS: "GOVT BOYS HIGH SCHOOL",
  GBPS: "GOVT BOYS PRIMARY SCHOOL",
  MC: "MUNICIPAL CORPORATION",
};

// Words people use for the same thing. These are added to the indexed name, so either
// spelling in the query finds it: "female high school" and "girls high school" both
// find GGHS, "government primary school" finds GPS.
export const SYNONYMS = {
  GIRL: ["GIRLS", "FEMALE"],
  GIRLS: ["FEMALE"],
  FEMALE: ["GIRLS"],
  BOY: ["BOYS", "MALE"],
  BOYS: ["MALE"],
  MALE: ["BOYS"],
  GOVT: ["GOVERNMENT"],
  GOVERNMENT: ["GOVT"],
  SCH: ["SCHOOL"],
  PRIMARY: ["PRY"],
  HIGHER: ["HIGH"],
};

const WORD_RE = /[A-Z0-9]+/g;

// Uppercase, drop punctuation, collapse spaces. `&` becomes AND so "S&T" reads "S T".
export function normalizeText(value) {
  return String(value ?? "")
    .toUpperCase()
    .replace(/&/g, " AND ")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function tokenize(value) {
  const out = normalizeText(value).match(WORD_RE);
  return out ?? [];
}

export function digitString(value) {
  return String(value ?? "").replace(/[^0-9]/g, "");
}

// A compact searchable form of an EMIS code: "3711-0028" -> "37110028".
export function normalizeEmis(value) {
  const d = digitString(value);
  return d || String(value ?? "").trim().toUpperCase();
}

// Tokens of one name, with abbreviation and synonym expansion, de-duplicated.
// Expansion recurses once more so the words an abbreviation expands to also pick up
// their synonyms: "GGES" -> GOVT GIRLS ELEMENTARY SCHOOL -> ... FEMALE ...
export function searchTokens(value) {
  const seen = new Set();
  const visit = (token, depth) => {
    if (!token || seen.has(token)) return;
    seen.add(token);
    if (depth >= 2) return;
    for (const word of (ABBREVIATIONS[token] ?? "").split(" ")) visit(word, depth + 1);
    for (const word of SYNONYMS[token] ?? []) visit(word, depth + 1);
  };
  for (const token of tokenize(value)) visit(token, 0);
  return [...seen];
}

// Restricted Damerau-Levenshtein (adjacent transposition counts as one edit).
// Returns `max + 1` as soon as the distance is known to exceed `max`.
export function editDistance(a, b, max = Infinity) {
  const s = String(a);
  const t = String(b);
  if (s === t) return 0;
  if (Math.abs(s.length - t.length) > max) return max + 1;
  let prev2 = null;
  let prev = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    const cur = new Array(t.length + 1);
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
      }
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[t.length];
}

// Consonant skeleton used to bridge the spellings SIS and the public use for the same
// place: NUR / NOOR, MUHAMMAD / MOHAMMAD, SHAHKOT / SAHKOT, RAHIM / RAHEEM. Loosely
// Soundex: keep the first letter, drop vowels and H/W/Y, collapse repeats, then map
// look-alike consonants onto one digit.
const PHONETIC_CODES = {
  B: "1", F: "1", P: "1", V: "1",
  C: "2", G: "2", J: "2", K: "2", Q: "2", S: "2", X: "2", Z: "2",
  D: "3", T: "3",
  L: "4",
  M: "5", N: "5",
  R: "6",
};

export function phoneticKey(value) {
  const word = String(value ?? "")
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .replace(/OO/g, "U")
    .replace(/EE/g, "I")
    .replace(/AA/g, "A")
    .replace(/OU/g, "U")
    .replace(/PH/g, "F");
  if (!word) return "";
  let out = word[0];
  let last = PHONETIC_CODES[word[0]] ?? "";
  for (let i = 1; i < word.length; i++) {
    const code = PHONETIC_CODES[word[i]] ?? "";
    if (code && code !== last) out += code;
    last = code;
  }
  return out.slice(0, 5);
}

// How many typos to forgive for a query word of this length. Short words stay exact:
// at three letters a single edit matches too much.
export function editBudget(length) {
  if (length >= 8) return 2;
  if (length >= 4) return 1;
  return 0;
}

const deletesOf = (word) => {
  const out = new Set([word]);
  for (let i = 0; i < word.length; i++) out.add(word.slice(0, i) + word.slice(i + 1));
  return out;
};

// Sorted, de-duplicated union of several postings lists, ascending.
function mergePostings(lists) {
  if (lists.length === 1) return lists[0];
  const out = [];
  for (const list of lists) {
    let i = 0;
    let j = 0;
    const merged = [];
    while (i < out.length && j < list.length) {
      const a = out[i];
      const b = list[j];
      if (a < b) merged.push(out[i++]);
      else if (a > b) merged.push(list[j++]);
      else { merged.push(a); i++; j++; }
    }
    while (i < out.length) merged.push(out[i++]);
    while (j < list.length) merged.push(list[j++]);
    out.length = 0;
    out.push(...merged);
  }
  return out;
}

function intersect(a, b) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i];
    const y = b[j];
    if (x === y) { out.push(x); i++; j++; }
    else if (x < y) i++;
    else j++;
  }
  return out;
}

// Lower bound: first index whose value is >= word.
// Markaz labels end with the SIS markaz id in brackets: "SATLUJ (111)". The id is an
// internal key, so it is not part of the searchable place name.
function markazText(label) {
  return String(label ?? "").replace(/\s*\(\d+\)\s*$/, "");
}

function lowerBound(vocab, word) {
  let lo = 0;
  let hi = vocab.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (vocab[mid] < word) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const MAX_PREFIX_TOKENS = 600;
const MAX_FUZZY_TOKENS = 400;

// Build the searchable index for a dashboard model (see scope.js createModel).
export function buildIndex(model) {
  const C = model.C;
  const d = model.data;
  const rows = model.rows;
  const nameTokens = new Array(rows.length);
  const placeTokens = new Array(rows.length);
  const nameText = new Array(rows.length);
  const postings = new Map();       // token -> ascending row ids
  const phonePostings = new Map();  // phonetic key -> ascending row ids
  const phoneCache = new Map();     // token -> phonetic key
  const vocabulary = new Set();

  const add = (token, i) => {
    let list = postings.get(token);
    if (!list) { list = []; postings.set(token, list); }
    if (list[list.length - 1] !== i) list.push(i);
  };

  const keyOf = (token) => {
    let key = phoneCache.get(token);
    if (key === undefined) {
      key = phoneticKey(token);
      phoneCache.set(token, key);
    }
    return key;
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const name = String(row[C.name] ?? "");
    nameText[i] = name;
    const tokens = searchTokens(name);
    nameTokens[i] = tokens;
    for (const t of tokens) {
      add(t, i);
      vocabulary.add(t);
      const key = keyOf(t);
      if (!key) continue;
      let list = phonePostings.get(key);
      if (!list) { list = []; phonePostings.set(key, list); }
      if (list[list.length - 1] !== i) list.push(i);
    }

    const places = new Set();
    const district = d.districts[row[C.district]];
    const tehsil = d.tehsils[row[C.tehsil]];
    const markaz = row[C.markaz] === null ? null : d.markaz[row[C.markaz]];
    for (const text of [district?.name, tehsil?.name, markazText(markaz?.label)]) {
      for (const t of searchTokens(text ?? "")) places.add(t);
    }
    placeTokens[i] = [...places];
    for (const t of places) { add(t, i); vocabulary.add(t); }
  }

  const vocab = [...vocabulary].sort();

  // One deletion per vocabulary word. Two words within edit distance 2 share a
  // deletion, so a query word's deletions find its near-misses without a full scan.
  const deleteIndex = new Map();
  for (let i = 0; i < vocab.length; i++) {
    const word = vocab[i];
    if (word.length < 4) continue;
    for (let k = 0; k < word.length; k++) {
      const key = word.slice(0, k) + word.slice(k + 1);
      let bucket = deleteIndex.get(key);
      if (!bucket) { bucket = []; deleteIndex.set(key, bucket); }
      bucket.push(i);
    }
  }

  const normalizedNames = nameText.map(normalizeText);
  const emisDigits = rows.map((row) => digitString(row[C.emis]));
  // Row ids ordered by EMIS code, so a code prefix is a binary search, not a scan.
  const codeOrder = rows.map((_, i) => i).sort((a, b) => (
    emisDigits[a] < emisDigits[b] ? -1 : emisDigits[a] > emisDigits[b] ? 1 : a - b
  ));

  return {
    model, rows, vocab, postings, deleteIndex, phonePostings, phoneCache, keyOf,
    nameTokens, placeTokens, nameText, normalizedNames, emisDigits, codeOrder,
    emisIndex: model.emisIndex,
  };
}

// Rows whose EMIS code matches the query digits: exact, then prefix, then (only when
// nothing better exists) anywhere in the code, then one typo away.
export function emisCandidates(index, digits) {
  const out = new Set();
  if (digits.length < 4) return out;
  const exact = index.emisIndex.get(digits);
  if (exact !== undefined) out.add(exact);

  const start = lowerBoundBy(index.codeOrder, index.emisDigits, digits);
  for (let k = start; k < index.codeOrder.length; k++) {
    const i = index.codeOrder[k];
    if (!index.emisDigits[i].startsWith(digits)) break;
    out.add(i);
  }
  if (out.size) return out;

  if (digits.length >= 5) {
    for (let i = 0; i < index.emisDigits.length; i++) {
      if (index.emisDigits[i].includes(digits)) out.add(i);
    }
  }
  if (out.size || digits.length < 6) return out;

  const budget = 1;   // one wrong digit is realistic; two matches too much noise
  for (let i = 0; i < index.emisDigits.length; i++) {
    const code = index.emisDigits[i];
    if (Math.abs(code.length - digits.length) > budget) continue;
    if (code.slice(0, 3) !== digits.slice(0, 3)) continue;
    if (editDistance(digits, code, budget) <= budget) out.add(i);
  }
  return out;
}

// Lower bound over an ordered row list, comparing EMIS strings.
function lowerBoundBy(order, codes, word) {
  let lo = 0;
  let hi = order.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (codes[order[mid]] < word) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Vocabulary words within the query word's typo budget, best first.
function fuzzyWords(index, word) {
  const budget = editBudget(word.length);
  if (!budget) return [];
  const scored = new Map();
  for (const key of deletesOf(word)) {
    const bucket = index.deleteIndex.get(key);
    if (!bucket) continue;
    for (const vi of bucket) {
      const candidate = index.vocab[vi];
      if (scored.has(candidate)) continue;
      const distance = editDistance(word, candidate, budget);
      if (distance > 0 && distance <= budget) scored.set(candidate, distance);
    }
  }
  return [...scored]
    .sort((a, b) => a[1] - b[1] || a[0].length - b[0].length)
    .slice(0, MAX_FUZZY_TOKENS)
    .map(([candidate, distance]) => ({ word: candidate, distance }));
}

function prefixWords(index, word) {
  const start = lowerBound(index.vocab, word);
  const out = [];
  for (let i = start; i < index.vocab.length && out.length < MAX_PREFIX_TOKENS; i++) {
    const candidate = index.vocab[i];
    if (!candidate.startsWith(word)) break;
    if (candidate !== word) out.push(candidate);
  }
  return out;
}

// Everything one query word can match, in tiers. Each tier is a list of vocabulary
// words plus the weight a match is worth.
function wordMatches(index, word) {
  const tiers = [];
  const exact = index.postings.get(word);
  if (exact) tiers.push({ kind: "exact", weight: 1, words: [word], postings: exact });

  const prefix = word.length >= 3 ? prefixWords(index, word) : [];
  if (prefix.length) {
    tiers.push({
      kind: "prefix", weight: 0.86, words: prefix,
      postings: mergePostings(prefix.map((w) => index.postings.get(w))),
    });
  }

  // Typo and phonetic tiers are only worth the work when nothing exact or prefixed
  // matched: they are the last resort for a word the index has never seen.
  if (!exact && !prefix.length) {
    const fuzzy = fuzzyWords(index, word);
    if (fuzzy.length) {
      const words = fuzzy.map((f) => f.word);
      tiers.push({
        kind: "fuzzy",
        weight: 0.78,
        words,
        postings: mergePostings(words.map((w) => index.postings.get(w))),
        fuzzy: new Map(fuzzy.map((f) => [f.word, f.distance])),
      });
    }
    // The same place spelled another way: NOOR PUR vs NURPUR, MOHAMMAD vs MUHAMMAD.
    const key = word.length >= 4 ? phoneticKey(word) : "";
    const phoneticRows = key.length >= 3 ? index.phonePostings.get(key) : null;
    if (phoneticRows) {
      tiers.push({ kind: "phonetic", weight: 0.55, words: [], postings: phoneticRows, key });
    }
  }
  return tiers;
}

// Best match of one query word inside a row's own token list. Returns null when the
// row has nothing close. `fuzzy` maps vocabulary words to their edit distance.
function matchInTokens(index, word, tokens, fuzzy, phoneKey = "") {
  let best = null;
  for (const token of tokens) {
    if (token === word) return { weight: 1, token };
    if (word.length >= 3 && token.startsWith(word)) {
      if (!best || best.weight < 0.86) best = { weight: 0.86, token };
      continue;
    }
    if (word.length >= 4 && token.length >= 4 && token.includes(word)) {
      if (!best || best.weight < 0.42) best = { weight: 0.42, token, loose: true };
    }
  }
  if (best && !best.loose) return best;
  if (fuzzy) {
    for (const token of tokens) {
      const distance = fuzzy.get(token);
      if (distance === undefined) continue;
      const weight = distance === 1 ? 0.78 : 0.6;
      if (!best || weight > best.weight) best = { weight, token, fuzzy: distance };
    }
  }
  if (phoneKey && phoneKey.length >= 3) {
    for (const token of tokens) {
      if (index.keyOf(token) !== phoneKey) continue;
      if (!best || best.weight < 0.55) best = { weight: 0.55, token, phonetic: true };
    }
  }
  return best;
}

// Score one row against the parsed query. Returns null unless every query word matched.
// `scoring` is { words, digits }: a pure code query has no words to match.
function scoreRow(index, i, scoring, fuzzyByWord) {
  const C = index.model.C;
  const row = index.rows[i];
  let sum = 0;
  let exactWords = 0;
  let approximate = false;
  const nameHits = [];
  const placeHits = [];

  for (const word of scoring.words) {
    const fuzzy = fuzzyByWord.get(word);
    const phoneKey = word.length >= 4 ? phoneticKey(word) : "";
    let hit = matchInTokens(index, word, index.nameTokens[i], fuzzy, phoneKey);
    const inName = Boolean(hit);
    if (!hit) hit = matchInTokens(index, word, index.placeTokens[i], fuzzy, phoneKey);
    if (!hit) return null;
    if (hit.fuzzy || hit.phonetic) approximate = true;
    const weight = inName ? hit.weight : hit.weight * 0.72;
    sum += weight;
    if (inName) {
      exactWords += hit.weight >= 0.86 ? 1 : 0;
      if (!nameHits.includes(hit.token)) nameHits.push(hit.token);
    } else if (!placeHits.includes(hit.token)) {
      placeHits.push(hit.token);
    }
  }

  const n = scoring.words.length;
  let score = n ? sum / n : 0;
  const name = index.normalizedNames[i];

  if (n) {
    const phrase = scoring.phrase;
    if (name === phrase) score += 4;
    else if (name.startsWith(phrase + " ") || name === phrase) score += 0.9;
    else if (name.includes(phrase)) score += 0.55;
    if (n > 1 && exactWords === n) score += 0.18;
  }

  // A query that looks like an EMIS code ranks code matches above everything else.
  if (scoring.digits.length >= 4) {
    const code = index.emisDigits[i];
    if (code === scoring.digits) score += 5;
    else if (code.startsWith(scoring.digits)) score += 1.6;
    else if (code.includes(scoring.digits)) score += 0.7;
    else if (scoring.digits.length >= 6) {
      const distance = editDistance(scoring.digits, code, 1);
      if (distance <= 1) score += 0.55;
    }
  }

  return {
    i,
    score,
    emis: String(row[C.emis]),
    nameHits,
    placeHits,
    exactWords,
    approximate,
  };
}

// Parse the raw query: words for the token engine, digits for the EMIS engine, and
// the EMIS prefix match (if the whole query is a code).
export function parseQuery(query) {
  const raw = String(query ?? "").trim();
  const words = tokenize(raw);
  const digits = digitString(raw);
  const letters = raw.replace(/[^A-Za-z]/g, "");
  const emisOnly = digits.length >= 4 && letters.length === 0;
  return { raw, words, digits, emisOnly };
}

const DEFAULT_LIMIT = 50;
const MAX_SCANNED = 20000;

// Search the index. Returns { query, parsed, kind, total, scanned, truncated,
// results: [{ i, score, emis, nameHits, placeHits }] }.
//
// `filter(i)` narrows results (the UI passes its district / wing / status filter).
// `limit` caps the returned rows; `total` still reports every match.
export function search(index, query, { limit = DEFAULT_LIMIT, filter = null } = {}) {
  const parsed = parseQuery(query);
  const empty = {
    query: parsed.raw, parsed, kind: "empty", total: 0, scanned: 0, truncated: false,
    matchedAll: true, districtCounts: new Array(index.model.data.districts.length).fill(0),
    results: [],
  };
  if (!parsed.words.length) return empty;

  // A pure digit query searches the code itself, then falls back to name tokens
  // (names carry chak numbers, so "50" is still a useful name search).
  const words = parsed.emisOnly ? [] : parsed.words;
  const wordTiers = new Map();
  for (const word of words) wordTiers.set(word, wordMatches(index, word));
  const emisRows = parsed.digits.length >= 4
    ? emisCandidates(index, parsed.digits)
    : new Set();

  // The strongest matches per word: a word only drops to a weaker tier (prefix,
  // then typo) when the tiers above it found nothing at all.
  function candidateLists() {
    const lists = [];
    for (const word of words) {
      const usable = wordTiers.get(word).filter((t) => t.postings.length);
      if (!usable.length) return null;        // this word matches nothing at all
      lists.push(usable[0].postings);
    }
    return lists;
  }

  let scanned = [];
  let kind = "name";

  if (parsed.emisOnly) {
    scanned = [...emisRows].sort((a, b) => a - b);
    kind = "emis";
    if (!scanned.length) {
      // No code matched: the digits may be part of a name ("CHAK NO 50").
      const seen = new Set();
      for (const word of tokenize(parsed.digits)) {
        for (const i of wordMatches(index, word)[0]?.postings ?? []) seen.add(i);
      }
      scanned = [...seen].sort((a, b) => a - b);
    }
  } else {
    let lists = candidateLists();
    if (lists) {
      lists = lists.slice().sort((a, b) => a.length - b.length);
      scanned = lists[0];
      for (let k = 1; k < lists.length && scanned.length; k++) scanned = intersect(scanned, lists[k]);
    }
    // Nothing matches every word: relax to rows that match any word, so a stray word
    // in the middle of a name still finds something.
    if (!scanned.length) {
      const seen = new Set(emisRows);
      for (const word of words) {
        for (const tier of wordTiers.get(word).slice(0, 1)) {
          for (const i of tier.postings) seen.add(i);
        }
      }
      scanned = [...seen].sort((a, b) => a - b);
      if (scanned.length) kind = "partial";
    }
  }
  if (!scanned.length) return { ...empty, kind };

  const strict = kind !== "partial";

  const fuzzyByWord = new Map();
  for (const word of words) {
    const tier = wordTiers.get(word).find((t) => t.fuzzy);
    if (tier) fuzzyByWord.set(word, tier.fuzzy);
  }

  if (filter) scanned = scanned.filter(filter);

  const scoring = { words, digits: parsed.digits, phrase: words.join(" ") };
  const C = index.model.C;
  const districtCounts = new Array(index.model.data.districts.length).fill(0);
  const scored = [];
  let total = 0;
  for (const i of scanned) {
    const row = strict
      ? scoreRow(index, i, scoring, fuzzyByWord)
      : partialScore(index, i, scoring, fuzzyByWord);
    if (!row) continue;
    total += 1;
    districtCounts[index.rows[i][C.district]] += 1;
    if (scored.length < MAX_SCANNED) scored.push(row);
  }
  const truncated = total > scored.length;

  const byCode = kind === "emis";
  scored.sort((a, b) =>
    b.score - a.score ||
    (byCode ? a.emis.localeCompare(b.emis)
      : (index.nameText[a.i] ?? "").length - (index.nameText[b.i] ?? "").length) ||
    a.emis.localeCompare(b.emis)
  );

  return {
    query: parsed.raw,
    parsed,
    kind,
    total,
    scanned: scanned.length,
    truncated,
    matchedAll: strict,
    districtCounts,
    results: scored.slice(0, limit),
  };
}

// Relaxed scoring: a row may miss words, but every miss lowers its score.
function partialScore(index, i, scoring, fuzzyByWord) {
  const row = index.rows[i];
  let sum = 0;
  let matched = 0;
  let approximate = false;
  const nameHits = [];
  const placeHits = [];
  for (const word of scoring.words) {
    const fuzzy = fuzzyByWord.get(word);
    const phoneKey = word.length >= 4 ? phoneticKey(word) : "";
    let hit = matchInTokens(index, word, index.nameTokens[i], fuzzy, phoneKey);
    const inName = Boolean(hit);
    if (!hit) hit = matchInTokens(index, word, index.placeTokens[i], fuzzy, phoneKey);
    if (!hit) continue;
    if (hit.fuzzy || hit.phonetic) approximate = true;
    matched += 1;
    sum += inName ? hit.weight : hit.weight * 0.72;
    if (inName) { if (!nameHits.includes(hit.token)) nameHits.push(hit.token); }
    else if (!placeHits.includes(hit.token)) placeHits.push(hit.token);
  }
  if (!matched) return null;
  const coverage = matched / scoring.words.length;
  let score = (sum / scoring.words.length) * coverage;
  if (scoring.digits.length >= 4) {
    const code = index.emisDigits[i];
    if (code === scoring.digits) score += 3;
    else if (code.startsWith(scoring.digits)) score += 0.8;
  }
  return {
    i,
    score,
    emis: String(row[index.model.C.emis]),
    nameHits,
    placeHits,
    matched,
    approximate,
  };
}

// Character ranges in `text` to wrap in <mark>: every case-insensitive occurrence of
// the tokens the search matched. Ranges never overlap and are returned sorted.
export function highlightRanges(text, hits) {
  const source = String(text ?? "");
  const lower = source.toUpperCase();
  const ranges = [];
  for (const hit of hits ?? []) {
    const needle = String(hit ?? "").toUpperCase();
    if (!needle) continue;
    let from = 0;
    while (from <= lower.length) {
      const at = lower.indexOf(needle, from);
      if (at < 0) break;
      ranges.push([at, at + needle.length]);
      from = at + needle.length;
      if (ranges.length > 24) break;
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [start, end] of ranges) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

// Escape HTML and wrap the highlighted ranges in <mark>.
export function highlightHtml(text, hits) {
  const source = String(text ?? "");
  const ranges = highlightRanges(source, hits);
  let html = "";
  let at = 0;
  for (const [start, end] of ranges) {
    html += escapeHtml(source.slice(at, start));
    html += `<mark>${escapeHtml(source.slice(start, end))}</mark>`;
    at = end;
  }
  html += escapeHtml(source.slice(at));
  return html;
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

// Shareable state: #q=<query>&d=<district id>&w=<wing code>&s=<status key>&e=<EMIS>
export function stateToHash(state) {
  const p = new URLSearchParams();
  if (state.q) p.set("q", state.q);
  if (state.district) p.set("d", state.district);
  if (state.wing) p.set("w", state.wing);
  if (state.status) p.set("s", state.status);
  if (state.emis) p.set("e", state.emis);
  return p.toString();
}

export function stateFromHash(model, hash) {
  const p = new URLSearchParams(String(hash ?? "").replace(/^#/, ""));
  const district = p.get("d");
  const wing = p.get("w");
  const status = p.get("s");
  const emis = p.get("e");
  return {
    q: p.get("q") ?? "",
    district: model.districtById.has(district) ? district : null,
    wing: model.data.wings.some((w) => w.code === wing) ? wing : null,
    status: model.data.statuses.some((s) => s.key === status) ? status : null,
    emis: model.emisIndex.has(String(emis)) ? String(emis) : null,
  };
}

// Filters are ANDed. `district` is a SIS district id, `wing` a wing code, `status` a
// status key ('mapped', 'no_coords', ...).
export function rowMatchesState(model, i, state) {
  if (!state) return true;
  const row = model.rows[i];
  const d = model.data;
  if (state.district && d.districts[row[model.C.district]].id !== state.district) return false;
  if (state.wing && d.wings[row[model.C.wing]].code !== state.wing) return false;
  if (state.status && d.statuses[row[model.C.status]].key !== state.status) return false;
  return true;
}
