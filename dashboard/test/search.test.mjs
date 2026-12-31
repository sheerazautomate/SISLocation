// Unit tests for dashboard/js/search-core.js. Run: npm --prefix dashboard test
import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import * as S from "../js/scope.js";
import * as Q from "../js/search-core.js";

const HERE = dirname(fileURLToPath(import.meta.url));

const STATUSES = [
  { key: "mapped", label: "Mapped", mapped: true },
  { key: "outside", label: "Outside Punjab", mapped: false },
  { key: "no_coords", label: "No coordinates", mapped: false },
  { key: "coord_error", label: "Coordinate error", mapped: false },
  { key: "not_in_sis", label: "Not in SIS", mapped: false },
  { key: "lookup_error", label: "Lookup error", mapped: false },
  { key: "pending", label: "Pending lookup", mapped: false },
];

// Seven schools over two districts, with the naming styles the real file uses:
// abbreviations (GGHS, GPS, GES), a chak number, and a school with no coordinates.
const FIXTURE = {
  columns: ["emis", "name", "wing", "district", "tehsil", "markaz", "school_id", "lat", "lon", "status", "n6", "n7", "n8"],
  statuses: STATUSES,
  wings: [
    { code: "SE", label: "Secondary Education (SE)" },
    { code: "W-EE", label: "Women's Elementary Education (W-EE)" },
    { code: "M-EE", label: "Male Elementary Education (M-EE)" },
  ],
  districts: [{ id: "1", name: "ATTOCK" }, { id: "2", name: "NANKANA SAHIB" }],
  tehsils: [
    { id: "11", name: "ATTOCK", district: 0 },
    { id: "12", name: "PINDI GHEB", district: 0 },
    { id: "21", name: "SHAHKOT", district: 1 },
  ],
  markaz: [
    { id: "111", label: "ATTOCK CITY (111)", tehsil: 0 },
    { id: "112", label: "PINDI GHEB (112)", tehsil: 1 },
    { id: "211", label: "SHAHKOT (211)", tehsil: 2 },
  ],
  built_at: "2026-12-31T00:00:00Z",
  counts: { schools: 8, mapped: 7, districts: 2 },
  rows: [
    ["37110028", "GGHSS ATTOCK CITY NO.1", 0, 0, 0, 0, "1001", 33.77, 72.36, 0, 1, 1, 1],
    ["37130015", "GGHS PINDI GHEB", 1, 0, 1, 1, "1002", 33.80, 72.24, 0, 1, 1, 1],
    ["37110029", "GGHS ATTOCK NO.2", 1, 0, 0, 0, "1003", 33.78, 72.35, 0, 1, 1, 1],
    ["35630074", "GHS NO. 1 SHAHKOT", 0, 1, 2, 2, "1004", 31.20, 73.27, 0, 1, 1, 1],
    ["35630677", "GPS NO. 2 SHAHKOT", 2, 1, 2, 2, "1005", 31.21, 73.28, 0, 1, 1, 1],
    ["39990001", "GGES CHAK NO. 50 MB", 1, 0, 1, null, null, null, null, 4, 1, 1, 1],
    ["37110030", "GPS MC CHOI WEST", 2, 0, 0, 0, "1007", 33.79, 72.34, 0, 1, 1, 1],
    ["37110040", "GPS NOORPUR", 2, 0, 0, null, "1008", 33.81, 72.37, 0, 1, 1, 1],
  ],
};

function build() {
  const model = S.createModel(structuredClone(FIXTURE));
  return { model, index: Q.buildIndex(model) };
}

const { model, index } = build();

const names = (result) => result.results.map((hit) => model.rows[hit.i][model.C.name]);

describe("normalising and tokenising", () => {
  test("case, punctuation and ampersands are normalised", () => {
    assert.equal(Q.normalizeText("  Govt. Girls-High School (No. 2)  "), "GOVT GIRLS HIGH SCHOOL NO 2");
    assert.equal(Q.normalizeText("GGHS & CO"), "GGHS AND CO");
    assert.deepEqual(Q.tokenize("GPS 50/MB, Chak No. 9"), ["GPS", "50", "MB", "CHAK", "NO", "9"]);
    assert.deepEqual(Q.tokenize(""), []);
    assert.deepEqual(Q.tokenize(null), []);
  });

  test("EMIS codes are reduced to digits", () => {
    assert.equal(Q.digitString("3711-0028"), "37110028");
    assert.equal(Q.normalizeEmis(" 37110028 "), "37110028");
    assert.equal(Q.normalizeEmis(""), "");
  });

  test("abbreviations expand to the words people type, in both directions", () => {
    const tokens = Q.searchTokens("GGHS PINDI GHEB");
    for (const word of ["GGHS", "GOVT", "GIRLS", "HIGH", "SCHOOL", "FEMALE"]) {
      assert.ok(tokens.includes(word), `${word} in ${tokens.join(" ")}`);
    }
    assert.ok(Q.searchTokens("GGES").includes("ELEMENTARY"));
    assert.ok(Q.searchTokens("girls").includes("FEMALE"), "synonyms work on plain words too");
    assert.deepEqual(Q.searchTokens(""), []);
  });

  test("markaz ids are not searchable as place names", () => {
    // The label is "ATTOCK CITY (111)"; the id must not become a token.
    assert.ok(!index.placeTokens[0].includes("111"));
    assert.ok(index.placeTokens[0].includes("ATTOCK"));
  });
});

describe("edit distance", () => {
  test("counts substitutions, insertions and transpositions", () => {
    assert.equal(Q.editDistance("ATTOCK", "ATTOCK"), 0);
    assert.equal(Q.editDistance("ATTOCK", "ATTOK"), 1);
    assert.equal(Q.editDistance("ATTOCK", "ATTCOK"), 1, "adjacent transposition is one edit");
    assert.equal(Q.editDistance("ATTOCK", "ATOCK"), 1);
    assert.equal(Q.editDistance("ATTOCK", "ATTCK"), 1);
    assert.equal(Q.editDistance("37110028", "37110082"), 1);
    assert.equal(Q.editDistance("ATTOCK", "NOWHERE"), 7);
  });

  test("stops early once the budget is exceeded", () => {
    assert.equal(Q.editDistance("ATTOCK", "NOWHERE", 1), 2, "returns max+1, not the real distance");
    assert.equal(Q.editDistance("ATTOCK", "ATTOCK", 0), 0);
  });

  test("the typo budget scales with word length", () => {
    assert.equal(Q.editBudget(3), 0);
    assert.equal(Q.editBudget(4), 1);
    assert.equal(Q.editBudget(7), 1);
    assert.equal(Q.editBudget(8), 2);
  });
});

describe("phonetic keys", () => {
  test("spellings that sound alike share a key", () => {
    assert.equal(Q.phoneticKey("NOORPUR"), Q.phoneticKey("NURPUR"));
    assert.equal(Q.phoneticKey("MUHAMMAD"), Q.phoneticKey("MOHAMMAD"));
    assert.equal(Q.phoneticKey("SHAHKOT"), Q.phoneticKey("SAHKOT"));
    assert.equal(Q.phoneticKey("RAHEEM"), Q.phoneticKey("RAHIM"));
    assert.notEqual(Q.phoneticKey("NOORPUR"), Q.phoneticKey("SIALKOT"));
    assert.equal(Q.phoneticKey(""), "");
    assert.equal(Q.phoneticKey("1234"), "");
    assert.ok(Q.phoneticKey("JARANWALA").startsWith("J"));
  });
});

describe("query parsing", () => {
  test("a long number is an EMIS search", () => {
    for (const text of ["37110028", "3711 0028", "3711-0028", "371100"]) {
      assert.equal(Q.parseQuery(text).emisOnly, true, text);
    }
  });

  test("names and short numbers are not", () => {
    assert.equal(Q.parseQuery("gghs attock").emisOnly, false);
    assert.equal(Q.parseQuery("gghs 3711").emisOnly, false);
    assert.equal(Q.parseQuery("50").emisOnly, false, "two digits is a chak number, not a code");
    assert.equal(Q.parseQuery("").words.length, 0);
  });
});

describe("EMIS search", () => {
  test("an exact code finds exactly one school", () => {
    const r = Q.search(index, "37110028");
    assert.equal(r.kind, "emis");
    assert.equal(r.total, 1);
    assert.deepEqual(names(r), ["GGHSS ATTOCK CITY NO.1"]);
  });

  test("spacing and punctuation in the code do not matter", () => {
    for (const text of ["3711 0028", "3711-0028", " 37110028 "]) {
      assert.equal(names(Q.search(index, text))[0], "GGHSS ATTOCK CITY NO.1", text);
    }
  });

  test("a prefix lists the codes that start with it", () => {
    const r = Q.search(index, "3711002");
    assert.equal(r.total, 2);
    assert.deepEqual(names(r).sort(), ["GGHSS ATTOCK CITY NO.1", "GGHS ATTOCK NO.2"].sort());
  });

  test("one wrong digit still finds the school", () => {
    const r = Q.search(index, "37110082");
    assert.equal(r.kind, "emis");
    assert.equal(names(r)[0], "GGHSS ATTOCK CITY NO.1");
  });

  test("an unknown code reports no results instead of guessing wildly", () => {
    const r = Q.search(index, "99999999");
    assert.equal(r.total, 0);
    assert.deepEqual(r.results, []);
  });
});

describe("name search", () => {
  test("every word must match, in any order", () => {
    assert.equal(names(Q.search(index, "gghs pindi gheb"))[0], "GGHS PINDI GHEB");
    assert.equal(names(Q.search(index, "gheb pindi gghs"))[0], "GGHS PINDI GHEB");
  });

  test("abbreviated names are searchable in full", () => {
    const r = Q.search(index, "girls high school pindi gheb");
    assert.equal(names(r)[0], "GGHS PINDI GHEB");
  });

  test("synonyms work for the words SIS never writes out", () => {
    const r = Q.search(index, "female elementary school chak 50");
    assert.equal(names(r)[0], "GGES CHAK NO. 50 MB");
  });

  test("a word prefix is enough", () => {
    const r = Q.search(index, "shahko");
    assert.equal(r.total, 2);
    assert.deepEqual(names(r).sort(), ["GHS NO. 1 SHAHKOT", "GPS NO. 2 SHAHKOT"]);
  });

  test("a typo is matched and flagged as approximate", () => {
    const r = Q.search(index, "attok");
    assert.ok(r.total > 0);
    // Every hit is about Attock: in its name, or in its district.
    for (const hit of r.results) {
      const name = String(model.rows[hit.i][model.C.name]);
      assert.ok(name.includes("ATTOCK") || hit.placeHits.includes("ATTOCK"), name);
    }
    const named = r.results.find((hit) => String(model.rows[hit.i][model.C.name]).includes("ATTOCK"));
    assert.equal(named.approximate, true, "a typo match says so");
  });

  test("a different spelling of the same place is matched", () => {
    // "NURPUR" is how many people spell the SIS "NOORPUR".
    const r = Q.search(index, "nurpur");
    assert.equal(names(r)[0], "GPS NOORPUR");
    assert.equal(r.results[0].approximate, true, "a phonetic match says so");
  });

  test("a two-letter typo is matched for long words", () => {
    const r = Q.search(index, "sahkot");
    assert.ok(names(r).includes("GHS NO. 1 SHAHKOT"));
  });

  test("place names are matched, and say so", () => {
    const r = Q.search(index, "gghs attock");
    const pindi = r.results.find((hit) => model.rows[hit.i][model.C.name] === "GGHS PINDI GHEB");
    assert.ok(pindi, "a GGHS in Attock district matches even without ATTOCK in its name");
    assert.ok(pindi.placeHits.includes("ATTOCK"));
    assert.equal(pindi.approximate, false, "a place match is exact, not approximate");
  });

  test("chak numbers and unit letters are tokens", () => {
    assert.deepEqual(names(Q.search(index, "chak 50 mb")), ["GGES CHAK NO. 50 MB"]);
  });

  test("word order matters for ranking, not for matching", () => {
    const exact = Q.search(index, "gghs attock no 2");
    assert.equal(names(exact)[0], "GGHS ATTOCK NO.2");
  });

  test("when no school has every word the closest matches are returned", () => {
    const r = Q.search(index, "gghs shahkot");
    assert.equal(r.kind, "partial");
    assert.ok(r.total > 0);
    assert.ok(Math.min(r.results.length, 1) > 0);
  });

  test("an empty query searches nothing", () => {
    const r = Q.search(index, "   ");
    assert.equal(r.kind, "empty");
    assert.equal(r.total, 0);
    assert.deepEqual(r.results, []);
  });
});

describe("result shape, limits and filters", () => {
  test("limit caps the rows but not the total", () => {
    const r = Q.search(index, "school", { limit: 2 });
    assert.equal(r.total, 8, "every name here is a school abbreviation");
    assert.equal(r.results.length, 2);
    assert.equal(r.truncated, false, "nothing was dropped from scoring");
  });

  test("each hit carries the EMIS code and the tokens to highlight", () => {
    const hit = Q.search(index, "pindi gheb").results[0];
    assert.equal(hit.emis, "37130015");
    assert.deepEqual(hit.nameHits.slice().sort(), ["GHEB", "PINDI"]);
    assert.equal(hit.approximate, false);
  });

  test("district counts add up to the total and follow the filter", () => {
    const r = Q.search(index, "school");
    assert.equal(r.districtCounts.reduce((a, b) => a + b, 0), r.total);
    const only = Q.search(index, "school", { filter: (i) => Q.rowMatchesState(model, i, { district: "2" }) });
    assert.equal(only.districtCounts[0], 0);
    assert.equal(only.districtCounts[1], only.total);
  });

  test("filters match district id, wing code and status key", () => {
    const state = (extra) => ({ district: null, wing: null, status: null, ...extra });
    const rowOf = (name) => model.rows.findIndex((row) => row[model.C.name] === name);
    assert.equal(Q.rowMatchesState(model, rowOf("GPS NO. 2 SHAHKOT"), state({ district: "2" })), true);
    assert.equal(Q.rowMatchesState(model, rowOf("GPS NO. 2 SHAHKOT"), state({ district: "1" })), false);
    assert.equal(Q.rowMatchesState(model, rowOf("GPS NO. 2 SHAHKOT"), state({ wing: "M-EE" })), true);
    assert.equal(Q.rowMatchesState(model, rowOf("GPS NO. 2 SHAHKOT"), state({ wing: "SE" })), false);
    assert.equal(Q.rowMatchesState(model, rowOf("GGES CHAK NO. 50 MB"), state({ status: "not_in_sis" })), true);
    assert.equal(Q.rowMatchesState(model, rowOf("GGES CHAK NO. 50 MB"), state({})), true);
  });

  test("a query with no matches still reports the filters' facets", () => {
    const r = Q.search(index, "zzzzzz");
    assert.equal(r.total, 0);
    assert.ok(r.districtCounts.every((n) => n === 0));
  });
});

describe("highlighting", () => {
  test("ranges are case-insensitive, sorted and merged", () => {
    assert.deepEqual(Q.highlightRanges("GGHS PINDI GHEB", ["GGHS", "PINDI"]), [[0, 4], [5, 10]]);
    assert.deepEqual(Q.highlightRanges("ATTOCK ATTO", ["ATT"]), [[0, 3], [7, 10]]);
    assert.deepEqual(Q.highlightRanges("AAAA", ["AAA"]), [[0, 3]], "no overlapping ranges");
    assert.deepEqual(Q.highlightRanges("nothing here", ["zzz"]), []);
    assert.deepEqual(Q.highlightRanges("GGHS", []), []);
  });

  test("matches are wrapped in <mark> and the text is escaped", () => {
    assert.equal(Q.highlightHtml("GGHS PINDI", ["GGHS"]), "<mark>GGHS</mark> PINDI");
    assert.equal(
      Q.highlightHtml("<b>GPS</b> & CO", ["GPS"]),
      "&lt;b&gt;<mark>GPS</mark>&lt;/b&gt; &amp; CO",
    );
    assert.equal(Q.escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
  });
});

describe("shareable search hash", () => {
  test("round-trips the query, filters and selected school", () => {
    const hash = Q.stateToHash({ q: "gghs attock", district: "1", wing: "W-EE", status: "mapped", emis: "37110029" });
    assert.equal(hash, "q=gghs+attock&d=1&w=W-EE&s=mapped&e=37110029");
    const back = Q.stateFromHash(model, "#" + hash);
    assert.deepEqual(back, { q: "gghs attock", district: "1", wing: "W-EE", status: "mapped", emis: "37110029" });
  });

  test("unknown values are dropped instead of breaking the page", () => {
    assert.deepEqual(Q.stateFromHash(model, "#d=999&w=XX&s=nope&e=123"),
      { q: "", district: null, wing: null, status: null, emis: null });
    assert.equal(Q.stateToHash({ q: "", district: null, wing: null, status: null, emis: null }), "");
    assert.deepEqual(Q.stateFromHash(model, ""),
      { q: "", district: null, wing: null, status: null, emis: null });
  });
});

// Optional checks against the generated dataset (python run.py dashboard).
const REAL = join(HERE, "..", "data", "schools.json");
describe("generated dataset", { skip: !existsSync(REAL) && "dashboard/data/schools.json not built" }, () => {
  let realModel;
  let realIndex;

  before(() => {
    realModel = S.createModel(JSON.parse(readFileSync(REAL, "utf8")));
    realIndex = Q.buildIndex(realModel);
  });

  test("every sampled school is found by its own EMIS code", () => {
    for (let i = 0; i < realModel.rows.length; i += 3971) {
      const emis = String(realModel.rows[i][realModel.C.emis]);
      const r = Q.search(realIndex, emis);
      assert.equal(r.results[0]?.i, i, `EMIS ${emis}`);
      assert.equal(r.total, 1, `EMIS ${emis} is unique`);
    }
  });

  test("every sampled school is found by its own name", () => {
    for (let i = 5; i < realModel.rows.length; i += 7919) {
      const name = String(realModel.rows[i][realModel.C.name]);
      const r = Q.search(realIndex, name, { limit: 400 });
      assert.ok(r.results.some((hit) => hit.i === i), `"${name}"`);
    }
  });

  test("abbreviation counts agree with the names in the file", () => {
    const expected = realModel.rows.filter(
      (row) => Q.searchTokens(row[realModel.C.name]).includes("GGHS"),
    ).length;
    assert.equal(Q.search(realIndex, "gghs", { limit: 1 }).total, expected);
    assert.ok(expected > 1000, "the snapshot really does use the abbreviation");
  });

  test("each district is reachable by name", () => {
    for (const district of realModel.data.districts) {
      const r = Q.search(realIndex, district.name, { limit: 1 });
      assert.ok(r.total > 0, district.name);
    }
  });

  test("a typo in a real school name is still found", () => {
    // "SHAHKOT" with the middle letters swapped, limited to Nankana Sahib.
    const district = realModel.data.districts.find((d) => d.name === "NANKANA SAHIB");
    const r = Q.search(realIndex, "shahkto", {
      limit: 3,
      filter: (i) => Q.rowMatchesState(realModel, i, { district: district.id }),
    });
    assert.ok(r.total > 0);
  });
});
