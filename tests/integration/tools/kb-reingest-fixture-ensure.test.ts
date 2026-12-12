/**
 * Integration Test: KB fixture ensure helper against the live API
 * (OpenSpec change speed-up-ai-integration-jobs, tasks 2.2 and 3.2)
 *
 * tests/integration/tools/helpers/kb-fixture-ensure.ts is what the three AI edge
 * files (intent-edge-cases-1, intent-edge-cases-2, domain-ambiguity-override-gate)
 * now run before every test instead of re-PUTting their whole KB fixture. Its
 * unit test (tests/unit/ci/kb-fixture-ensure.test.ts) pins the rules against a
 * fake API; this file pins them against the real one, because the rules rest on
 * facts of the real listing (GET /api/v1/knowledge/documents) that a fake only
 * models: it counts every stored chunk of a URI (retired ones included), reports
 * no lifecycle state, and reports chunksScanned === limit when the scan is cut
 * short.
 *
 * Every test owns its own documents (unique URIs and unique, mutually dissimilar
 * subjects), so the tests run concurrently and the duplicate-content check of
 * PUT /api/v1/knowledge (a global similarity search, rest-api.ts) cannot fire
 * between them or against the other files of the kb-deduplication-reingest job
 * (whose documents are all about IT platforms; none of these are).
 *
 * This file never issues the global DELETE /api/v1/knowledge: the other files of
 * its job share the collection. It deletes only its own URIs, before and after.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import {
  KB_DOCUMENTS_LIST_PATH,
  KB_INGEST_PATH,
  ensureFixtures,
  ingestFixtures,
  type KbFixtureDoc,
  type KbFixtureHttpClient,
  type KbFixtureOptions,
} from './helpers/kb-fixture-ensure.js';

const URI_PREFIX = 'test-fixture-ensure:';
const RUN_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

// ── Fixture documents: one distinct real-world subject each ────────────────

const FIXTURE_TEXT: Record<string, string> = {
  // All present
  'present-bell-founding': `Medieval bell founding

Medieval bell founders cast church bells in bronze, an alloy of roughly four parts copper to one part tin. The founder shaped a clay core and a clay cope on a loam-and-horsehair mould, baked them dry in a pit, then lowered the cope over the core to leave a narrow cavity in the shape of the bell. Molten bronze was poured in a single continuous stream so the metal did not cool in layers and crack the shoulder of the bell.

After the bell cooled for several days it was dug out, and the tuner turned its inside wall on a lathe to shave metal from the strike point, lowering the pitch of each partial tone. A well-tuned bell sounds a hum, a prime, a tierce, a quint and a nominal in a fixed ratio. Founders recorded the profile of successful bells on parchment templates and reused them for generations.`,
  'present-glacier-hydrology': `Alpine glacier hydrology

Alpine glaciers store winter snowfall as ice and release it as meltwater through a drainage system that changes with the season. In early summer water flows mostly over the surface in channels called supraglacial streams, which plunge into vertical shafts known as moulins and then travel along the glacier bed. Subglacial channels are narrow and pressurised, so the discharge at the glacier snout rises and falls sharply with the afternoon melt.

Hydrologists measure this discharge with gauging stations downstream and with dye tracing, in which a harmless fluorescent dye poured into a moulin is timed on its way to the snout. A fast, sharp dye return means an efficient channelised network, while a slow, smeared return points to a distributed system of linked cavities that carries water less quickly and lifts the ice from its bed.`,
  // One deleted
  'one-baroque-counterpoint': `Baroque fugue and counterpoint

A Baroque fugue opens with a single voice stating a short melodic subject, which a second voice then answers a fifth higher while the first voice continues with a countersubject. Composers such as Johann Sebastian Bach built the middle section from episodes that sequence fragments of the subject through related keys, returning to the tonic only near the end. Writing in strict counterpoint forbids parallel fifths and octaves between voices.

Students learn the craft through species counterpoint, adding one note against each note of a given melody, then two, four and finally florid notes. The goal is independent melodic lines that nonetheless form consonant intervals on the strong beats. Devices such as stretto, inversion and augmentation let the subject overlap with itself, which gives a fugue its characteristic sense of accumulating tension.`,
  'one-hydrothermal-vents': `Deep-sea hydrothermal vent ecosystems

Hydrothermal vents on mid-ocean ridges eject water heated to more than three hundred degrees Celsius, rich in hydrogen sulfide and dissolved metals. No sunlight reaches these sites, so the food web rests on chemosynthetic bacteria that oxidise sulfide to gain energy. Giant tube worms have no mouth or gut and instead house those bacteria inside a specialised organ, supplying them with sulfide and oxygen carried in haemoglobin.

Around the chimneys live blind shrimp, vent crabs, limpets and pale mussels, each occupying a ring defined by temperature and chemistry. Individual vents are short-lived, lasting years to decades before the plumbing clogs or the magma source moves, so larvae must travel along the ridge in deep currents to colonise new fields. Mapping these larval pathways is a major aim of submersible expeditions.`,
  'one-dry-stone-walling': `Dry stone wall construction

A dry stone wall holds together by weight and friction alone, with no mortar. The waller digs out a shallow trench, sets large foundation stones along both faces, and builds upward in courses, always laying each stone so it bridges the joint between two stones below. The batter, or inward lean of each face, is kept steady with a wooden frame, and hearting, the small rubble packed between the faces, wedges everything tight.

At regular heights long through-stones span the whole thickness of the wall to tie the two faces together, and a row of cover stones set on edge finishes the top. A good wall in upland pasture shrugs off frost and wind for a century. Gaps called hogg holes were left at the base to let sheep move between fields, and are closed with a single removable stone.`,
  // All deleted
  'all-coral-nurseries': `Coral reef restoration nurseries

Coral restoration groups grow fragments of staghorn and elkhorn coral on underwater frames suspended in open water, away from predators and sediment. Divers snap off small branches from healthy donor colonies, hang them from monofilament or tie them to PVC trees, and check them monthly for algae and snails. Fragments grow several centimetres a month in warm clear water, far faster than in the wild where they are often smothered.

Once the branches reach a hand span they are carried to a degraded reef and cemented or wired to bare limestone in clusters, so the colonies fuse into a single thicket as they grow. Practitioners track survival by photographing each outplant over the following years. Heat waves still bleach many of the transplants, which is why nurseries now cultivate genotypes that tolerate warmer water.`,
  'all-hand-loom-weaving': `Tapestry weaving on a hand loom

Tapestry weaving on a hand loom builds a picture from coloured weft threads that are packed down so tightly they hide the warp completely. The weaver stretches vertical warp threads of strong linen or cotton on the frame, then passes each colour through only the section where that colour belongs, using small wooden bobbins rather than a shuttle that crosses the full width. The design is traced onto the warp from a full-size drawing called a cartoon.

Where two colour areas meet along a vertical line, the weaver either interlocks the wefts around a shared warp or leaves a tiny slit that is later sewn closed. Hatching, in which two shades are woven in alternating wedges, produces a soft gradient. A palace-size tapestry could take a workshop of a dozen weavers several years, advancing only a few centimetres in a week.`,
  // Truncated scan
  'truncated-winter-beekeeping': `Winter management of a honey bee colony

A honey bee colony survives winter by clustering around the queen and shivering its flight muscles to generate heat, rotating bees from the cold outside of the ball to the warm centre. The cluster moves slowly across the comb to reach stored honey, so a beekeeper leaves each hive with enough stores, roughly fifteen kilograms in a cold climate, and avoids opening the box once temperatures drop below about ten degrees.

Before the cold arrives the beekeeper treats the colony for varroa mites, reduces the entrance with a mouse guard and tilts the hive slightly forward so that condensation runs out of the front rather than dripping on the cluster. Ventilation matters more than insulation, because damp kills more colonies than frost. A hefted weight check through the season shows whether the stores are running low.`,
  'truncated-falconry-training': `Training a falcon

Training a falcon starts with manning, the weeks during which the bird becomes used to the falconer's presence on the glove. The bird is weighed every day on a small scale and fed measured portions so that it flies willingly to the fist for food without being underfed. Jesses of soft leather are fitted to the legs, a swivel and leash tether the bird to a perch, and a hood calms it while it is carried through noisy places.

Once the falcon comes reliably to the glove it is flown on a long line to a lure, a leather pad on a cord that is swung to imitate prey. Later it flies free and learns to stoop, the steep dive that gives a peregrine its speed. The mews, the shed where a falcon spends the moult, is kept dark, clean and quiet so the new feathers grow without stress bars.`,
  // Retired limit: the control is a normal (active) document, the other is first ingested as retired (see RETIRED_FRONTMATTER)
  'limit-lighthouse-lens-optics': `Lighthouse Fresnel lens optics

A Fresnel lens replaced the thick solid glass of older lighthouse lamps with concentric rings of prisms, which bend the light of a single flame into a narrow horizontal beam. The central panels are refracting, while the prisms above and below use total internal reflection to capture light that would otherwise escape toward sky and sea. Augustin Fresnel designed the first order lens, with a focal length of about eighty centimetres, in the 1820s.

A clockwork mechanism rotated the lens around the lamp so that the beam swept the horizon, and the number and spacing of the bull's-eye panels gave each lighthouse a distinct flash pattern that mariners looked up in their charts. The keepers wound the weights every few hours, trimmed the wick, and polished the brass and glass so that no film of soot reduced the range of the beam.`,
  'limit-obsidian-knapping': `Obsidian knapping

Obsidian is volcanic glass that fractures conchoidally, leaving edges only a few molecules thick, which prehistoric knappers exploited to make blades and projectile points. The knapper strikes a core with a hammerstone to remove long blades, then refines each piece by pressure flaking with a pointed antler tip, pushing off small flakes along the margin to thin and shape the edge.

Because obsidian from each volcanic source has a characteristic trace-element fingerprint, archaeologists can match a blade found far from any volcano to the flow it came from and so reconstruct trade routes across thousands of kilometres. The hydration rind that slowly forms on a freshly broken surface also gives a rough date for when the tool was made.`,
};

// A first ingestion honors `lifecycle-state: retired` (knowledge-ingestion.ts): every chunk of this document is
// stored retired from the start, so no active chunk of it ever exists.
const RETIRED_SOURCE = 'limit-obsidian-knapping';
const RETIRED_FRONTMATTER = [
  '---',
  'type: kb-index',
  'title: Obsidian knapping archive note',
  'description: An archived note on obsidian knapping, first ingested as retired.',
  'tags:',
  '  - archive',
  '  - obsidian',
  'timestamp: "2026-11-23T00:00:00Z"',
  'scope: internal',
  'lifecycle-state: retired',
  '---',
  '',
].join('\n');

const docOf = (name: string): KbFixtureDoc => ({ uri: `${URI_PREFIX}${name}`, source: name });
const docsOf = (...names: string[]): KbFixtureDoc[] => names.map(docOf);

/** Content for a declared document: `source` is the key into FIXTURE_TEXT (title, blank line, two paragraphs). */
function contentOf(doc: KbFixtureDoc): string {
  const [title, ...paragraphs] = FIXTURE_TEXT[doc.source].split('\n\n');
  const frontmatter = doc.source === RETIRED_SOURCE ? RETIRED_FRONTMATTER : '';
  return `${frontmatter}# ${title} (run ${RUN_ID})\n\n${paragraphs.join('\n\n')}\n`;
}

/** `toMatchObject` shapes for `listingOf`: every URI is listed and passes the helper's presence rule, or is not listed. */
const listedPresent = (uris: string[]): Record<string, unknown> =>
  Object.fromEntries(uris.map((uri) => [uri, { listed: true, presentByRule: true }]));
const notListed = (uris: string[]): Record<string, unknown> =>
  Object.fromEntries(uris.map((uri) => [uri, { listed: false }]));

/** Exactly one diagnostic was logged, and it names `fragment`. */
function expectOneLogContaining(logs: string[], fragment: string): void {
  expect(logs).toHaveLength(1);
  expect({ log: logs[0] }).toMatchObject({ log: expect.stringContaining(fragment) });
}

const ALL_DOC_URIS = Object.keys(FIXTURE_TEXT).map((name) => docOf(name).uri);

// ── Tests ──────────────────────────────────────────────────────────────────

describe.concurrent('KB fixture ensure helper against the live API', () => {
  const integrationTest = new IntegrationTest();
  const client: KbFixtureHttpClient = integrationTest.httpClient;

  /** Per-test options: the helper reads content from FIXTURE_TEXT and reports its diagnostics here. */
  function optionsWithLogs(): { options: KbFixtureOptions; logs: string[] } {
    const logs: string[] = [];
    return { options: { readContent: contentOf, log: (message) => logs.push(message) }, logs };
  }

  async function deleteByUri(uri: string) {
    // By URI only: the global DELETE /api/v1/knowledge would wipe the other files' documents.
    return integrationTest.httpClient.delete(`${KB_INGEST_PATH}?uri=${encodeURIComponent(uri)}`);
  }

  /** What the real listing says about each given URI right now. */
  async function listingOf(uris: string[]): Promise<Record<string, Record<string, unknown>>> {
    const response = await integrationTest.httpClient.get(KB_DOCUMENTS_LIST_PATH);
    expect(response).toMatchObject({
      success: true,
      data: { documents: expect.any(Array), chunksScanned: expect.any(Number), limit: expect.any(Number) },
    });
    const { documents, chunksScanned, limit } = response.data as {
      documents: Array<{ uri: string; chunkCount: number; totalChunks: number; ingestedAt?: string }>;
      chunksScanned: number;
      limit: number;
    };
    // The helper only trusts a scan that was not cut short.
    expect({ scanComplete: chunksScanned < limit }).toMatchObject({ scanComplete: true });

    const byUri = new Map(documents.map((entry) => [entry.uri, entry]));
    return Object.fromEntries(
      uris.map((uri) => {
        const entry = byUri.get(uri);
        return [
          uri,
          entry
            ? {
                listed: true,
                chunkCount: entry.chunkCount,
                totalChunks: entry.totalChunks,
                ingestedAt: entry.ingestedAt,
                // the helper's presence rule, evaluated on the real response
                presentByRule: entry.totalChunks >= 1 && entry.chunkCount >= entry.totalChunks,
              }
            : { listed: false, presentByRule: false },
        ];
      })
    );
  }

  async function searchWithinUri(uri: string, query: string) {
    return integrationTest.httpClient.get(
      `${KB_INGEST_PATH}?q=${encodeURIComponent(query)}&uriFilter=${encodeURIComponent(uri)}&limit=5`
    );
  }

  const cleanup = async (): Promise<void> => {
    await Promise.all(ALL_DOC_URIS.map((uri) => deleteByUri(uri)));
  };

  // Clean state once for this file's own documents (never a global delete).
  beforeAll(cleanup, 300000);
  afterAll(cleanup, 300000);

  test('every declared document present: writes nothing, also after an unconditional re-ingest', async () => {
    const docs = docsOf('present-bell-founding', 'present-glacier-hydrology');
    const uris = docs.map((doc) => doc.uri);
    const { options, logs } = optionsWithLogs();

    const ingested = await ingestFixtures(client, docs, options);
    expect({ ingested }).toMatchObject({ ingested: uris });

    const before = await listingOf(uris);
    expect(before).toMatchObject(listedPresent(uris));

    const written = await ensureFixtures(client, docs, options);

    expect({ written, logs }).toMatchObject({ written: [], logs: [] });
    // Nothing was rewritten: a rewrite would add a stored version (chunkCount) and a new ingestedAt.
    expect(await listingOf(uris)).toMatchObject(before);

    // The unconditional re-ingest (the start-of-file step) of the same content writes nothing: the active version
    // already holds it (GitHub issue #264). The helper still reads the documents as present.
    const reingested = await ingestFixtures(client, docs, options);
    expect({ reingested }).toMatchObject({ reingested: uris });
    expect(await listingOf(uris)).toMatchObject(listedPresent(uris));

    const writtenAfterReingest = await ensureFixtures(client, docs, options);
    expect({ writtenAfterReingest, logs }).toMatchObject({ writtenAfterReingest: [], logs: [] });
  }, 300000);

  test('after DELETE ?uri= of one document: writes exactly that URI and leaves the others untouched', async () => {
    const docs = docsOf('one-baroque-counterpoint', 'one-hydrothermal-vents', 'one-dry-stone-walling');
    const [first, middle, last] = docs.map((doc) => doc.uri);
    const { options, logs } = optionsWithLogs();
    await ingestFixtures(client, docs, options);
    const before = await listingOf([first, middle, last]);
    expect(before).toMatchObject(listedPresent([first, middle, last]));

    expect(await deleteByUri(middle)).toMatchObject({ success: true, data: { uri: middle } });
    expect(await listingOf([middle])).toMatchObject(notListed([middle]));

    const written = await ensureFixtures(client, docs, options);

    expect({ written }).toMatchObject({ written: [middle] });
    expectOneLogContaining(logs, middle);
    const after = await listingOf([first, middle, last]);
    expect(after).toMatchObject({
      ...listedPresent([middle]),
      // the two documents that were never deleted are exactly as they were: no extra version, same ingestedAt
      [first]: before[first],
      [last]: before[last],
    });
  }, 300000);

  test('after deleting every declared document by URI: writes all of them, in declaration order', async () => {
    const docs = docsOf('all-coral-nurseries', 'all-hand-loom-weaving');
    const uris = docs.map((doc) => doc.uri);
    const { options, logs } = optionsWithLogs();
    await ingestFixtures(client, docs, options);

    for (const uri of uris) {
      expect(await deleteByUri(uri)).toMatchObject({ success: true, data: { uri } });
    }
    expect(await listingOf(uris)).toMatchObject(notListed(uris));

    const written = await ensureFixtures(client, docs, options);

    expect({ written }).toMatchObject({ written: uris });
    expectOneLogContaining(logs, uris.join(', '));
    expect(await listingOf(uris)).toMatchObject(listedPresent(uris));
  }, 300000);

  test('a listing whose scan is cut short (chunksScanned === limit) leaves presence unknown: every declared document is written', async () => {
    const docs = docsOf('truncated-winter-beekeeping', 'truncated-falconry-training');
    const uris = docs.map((doc) => doc.uri);
    const { options, logs } = optionsWithLogs();

    // The listing and the ingest are scoped to this test's documents through metadata.sourceIdentifier, so the
    // chunk count the limit is derived from cannot change because a concurrent test of this file ingests or deletes.
    const sourceIdentifier = `test-fixture-ensure-${RUN_ID}`;
    const sourceQuery = `sourceIdentifier=${encodeURIComponent(sourceIdentifier)}`;
    const scopedListing = `${KB_DOCUMENTS_LIST_PATH}?${sourceQuery}`;
    const scopedClient = (limit?: number): KbFixtureHttpClient => ({
      get: (path) => integrationTest.httpClient.get(`${path}?${sourceQuery}${limit === undefined ? '' : `&limit=${limit}`}`),
      put: (path, body) => integrationTest.httpClient.put(path, { ...body, metadata: { sourceIdentifier } }),
    });
    await ingestFixtures(scopedClient(), docs, options);

    const full = await integrationTest.httpClient.get(scopedListing);
    expect(full).toMatchObject({ success: true, data: { totalDocuments: 2, chunksScanned: expect.any(Number) } });
    const storedChunks: number = full.data.chunksScanned;
    expect({ enoughChunksToCut: storedChunks >= 2 }).toMatchObject({ enoughChunksToCut: true });

    // A complete scan of the scoped listing: both documents are present, nothing is written.
    const writtenWhenComplete = await ensureFixtures(scopedClient(), docs, options);
    expect({ writtenWhenComplete, logs }).toMatchObject({ writtenWhenComplete: [], logs: [] });

    // The same listing cut one chunk short: the API reports chunksScanned === limit, which is what the helper
    // reads as "the scan stopped at the limit". Every document but one is still complete in the window, so only
    // the unknown rule (not the per-document rule) makes the helper write both documents.
    const cut = storedChunks - 1;
    expect(await integrationTest.httpClient.get(`${scopedListing}&limit=${cut}`)).toMatchObject({
      success: true,
      data: { chunksScanned: cut, limit: cut },
    });
    const written = await ensureFixtures(scopedClient(cut), docs, options);

    expect({ written }).toMatchObject({ written: uris });
    expectOneLogContaining(logs, `presence unknown (listing scan reached its limit (${cut} of ${cut} chunks)); ingesting all 2`);
    expect(await listingOf(uris)).toMatchObject(listedPresent(uris));
  }, 300000);

  test('known limit (design D2): a document first ingested as retired is listed, reported present, not rewritten, and not searchable', async () => {
    // This test pins a LIMIT of the presence check, not a completeness contract. The documents listing counts
    // every stored chunk of a URI, retired ones included, and carries no lifecycle state, so a document with no
    // active chunk reads as present. Search excludes retired chunks, so that document cannot be found. If a
    // change closes this limit (for example a listing that filters to active chunks), update this test on purpose.
    // The exposure is bounded: the next file's unconditional start-of-file ingest rewrites the document.
    const control = docOf('limit-lighthouse-lens-optics');
    const retired = docOf('limit-obsidian-knapping');
    const { options, logs } = optionsWithLogs();

    await ingestFixtures(client, [retired, control], options);

    expect(await listingOf([retired.uri, control.uri])).toMatchObject(listedPresent([retired.uri, control.uri]));
    const before = await listingOf([retired.uri]);

    const written = await ensureFixtures(client, [retired, control], options);

    expect({ written, logs }).toMatchObject({ written: [], logs: [] });
    expect(await listingOf([retired.uri])).toMatchObject(before);

    // Qdrant indexes new vectors asynchronously, so a search that returns nothing right after an ingest proves
    // nothing. The control, an ordinary document ingested at the same time, must become searchable first; only
    // then does "the retired document returns no chunk" mean something.
    let controlSearch = await searchWithinUri(control.uri, 'Fresnel lens prisms lighthouse beam');
    for (let attempt = 0; attempt < 5 && (controlSearch.data?.chunks?.length ?? 0) === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      controlSearch = await searchWithinUri(control.uri, 'Fresnel lens prisms lighthouse beam');
    }
    expect(controlSearch).toMatchObject({
      success: true,
      data: { chunks: expect.arrayContaining([expect.objectContaining({ uri: control.uri })]) },
    });

    expect(await searchWithinUri(retired.uri, 'obsidian conchoidal fracture pressure flaking blades')).toMatchObject({
      success: true,
      data: { chunks: [] },
    });
  }, 300000);
});
