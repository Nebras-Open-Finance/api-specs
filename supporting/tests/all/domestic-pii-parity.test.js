const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const YAML = require('yaml');
const { standardsLinesFrom, findEffectiveSpec, relativeToRepo } = require('../helpers');

// The decoded Domestic Payment PII is created by the TPP and carried through every
// hop of a domestic payment:
//
//   Consent shape — `Initiation: { DebtorAccount, Creditor: [ ... ] }`
//     Standards PAR                      the TPP stages the consent
//     Consent Manager                    the Hub stores it
//     Ozone Connect Consent Events       the Hub delivers it to the LFI
//     Ozone Connect CAAP Operations      CAAP augments / validates it with the LFI
//
//   Payment shape — `Initiation` is the one creditor being paid
//     Standards POST /payments           the TPP initiates the payment
//     Consent Manager                    the Hub stores it
//     Ozone Connect Bank Service Init.   the Hub forwards it to the LFI
//
// Standards PAR is the reference. Every consent-shape copy must match it exactly.
// A payment-shape copy must match it with `Initiation` replaced by a single
// `Creditor[]` item: a payment pays one of the consent's creditors and never
// carries the DebtorAccount, which is fixed by the consent.
//
// Out of scope:
//   * Risk — governed by risk-schema-parity.test.js; compared here for presence only.
//   * International and Bulk/Batch PII.
//   * The encoded JWE form, and legacy decoded forms (e.g. `AEPaymentConsentPII`)
//     that the Hub keeps alongside the Domestic PII for older consents.

// The Domestic / International PII split was introduced at v2.1.
const FIRST_LINE = { major: 2, minor: 1 };

const CONSENT = 'consent';
const PAYMENT = 'payment';

// `hubSuperset`: the Consent Manager and Consent Events read back consents
// staged under earlier Standards versions, so some shared schemas (e.g.
// `AEAddress`) are an `anyOf` of the legacy and the current Standards shape. On
// those specs an `anyOf` passes when one of its options matches Standards
// exactly. Every other spec must match exactly.
const CANONICAL = {
  label: 'Standards PAR',
  category: 'standards',
  file: 'uae-authorization-endpoints-openapi.yaml',
  schema: 'AEBankServiceInitiationRichAuthorizationRequests.AEDomesticPaymentPII',
};

const SURFACES = [
  {
    label: 'Standards POST /payments',
    category: 'standards',
    file: 'uae-bank-initiation-openapi.yaml',
    schema: 'AEBankServiceInitiation.AEDomesticPaymentPIIProperties',
    shape: PAYMENT,
  },
  {
    label: 'Consent Manager (consent)',
    category: 'api-hub',
    file: 'uae-api-hub-consent-manager-openapi.yaml',
    schema: 'AEBankServiceInitiationRichAuthorizationRequests.AEDomesticPaymentPII',
    shape: CONSENT,
    hubSuperset: true,
  },
  {
    label: 'Consent Manager (payment)',
    category: 'api-hub',
    file: 'uae-api-hub-consent-manager-openapi.yaml',
    schema: 'AEBankServiceInitiation.AEDomesticPaymentPIIProperties',
    shape: PAYMENT,
    hubSuperset: true,
  },
  {
    label: 'Ozone Connect Consent Events',
    category: 'ozone-connect',
    file: 'uae-ozone-connect-consent-events-actions-openapi.yaml',
    schema: 'AEBankServiceInitiationRichAuthorizationRequests.AEDomesticPaymentPII',
    shape: CONSENT,
    hubSuperset: true,
  },
  {
    label: 'Ozone Connect CAAP Operations',
    category: 'ozone-connect',
    file: 'uae-ozone-connect-caap-operations-openapi.yaml',
    // CAAP namespaces every schema it shares with Consent Events.
    schema: 'OzoneConnectConsentEventActionAPIs.AEBankServiceInitiationRichAuthorizationRequests.AEDomesticPaymentPII',
    shape: CONSENT,
  },
  {
    label: 'Ozone Connect Bank Service Initiation',
    category: 'ozone-connect',
    file: 'uae-ozone-connect-bank-service-initiation-openapi.yaml',
    schema: 'AEBankServiceInitiation.AEDomesticPaymentPIIProperties',
    shape: PAYMENT,
  },
];

// Documentation only — not part of the wire contract.
const DOC_KEYS = new Set(['description', 'example', 'examples', 'title']);
// Keywords whose array value is a set: order carries no meaning.
const UNORDERED = new Set(['required', 'enum']);

const SCHEMAS_PREFIX = '#/components/schemas/';
const RISK_MARKER = '<Risk — see risk-schema-parity.test.js>';

// Inline every local schema $ref, drop documentation keys and sort set-valued
// arrays, so two schemas compare equal exactly when they accept the same values.
function resolve(node, schemas, seen = new Set()) {
  if (Array.isArray(node)) return node.map(n => resolve(n, schemas, seen));
  if (!node || typeof node !== 'object') return node;
  if (typeof node.$ref === 'string' && node.$ref.startsWith(SCHEMAS_PREFIX)) {
    const name = node.$ref.slice(SCHEMAS_PREFIX.length);
    if (seen.has(name)) return { $cycle: name };
    if (!schemas[name]) return { $unresolved: name };
    return resolve(schemas[name], schemas, new Set([...seen, name]));
  }
  const out = {};
  for (const key of Object.keys(node).sort()) {
    if (DOC_KEYS.has(key) || key.startsWith('x-')) continue;
    const value = resolve(node[key], schemas, seen);
    out[key] = UNORDERED.has(key) && Array.isArray(value) ? [...value].sort() : value;
  }
  return out;
}

// The resolved PII envelope, with Risk reduced to a presence marker.
function loadPii(schemas, name) {
  const envelope = schemas[name];
  if (envelope?.properties?.Risk) {
    return resolve({ ...envelope, properties: { ...envelope.properties, Risk: RISK_MARKER } }, schemas);
  }
  return resolve(envelope, schemas);
}

// Every schema offered as a branch of a `PersonalIdentifiableInformation` property.
function piiBranches(doc) {
  const names = new Set();
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    const pii = node.properties?.PersonalIdentifiableInformation;
    if (pii) {
      for (const branch of [pii, ...(pii.anyOf || []), ...(pii.oneOf || [])]) {
        if (typeof branch?.$ref === 'string') names.add(branch.$ref.slice(SCHEMAS_PREFIX.length));
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== 'example' && key !== 'examples') visit(value);
    }
  };
  visit(doc);
  return names;
}

// Payment shape from consent shape: `Initiation` becomes one `Creditor[]` item.
function asPaymentShape(consent) {
  return {
    ...consent,
    properties: { ...consent.properties, Initiation: consent.properties.Initiation.properties.Creditor.items },
  };
}

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Collects { keys, expected, found } for every point where `found` differs from `expected`.
function compare(expected, found, keys, hubSuperset, out) {
  if (same(expected, found)) return;

  if (hubSuperset && isObject(found) && Array.isArray(found.anyOf) && !(isObject(expected) && 'anyOf' in expected)
    && Object.keys(found).length === 1) {
    const attempts = found.anyOf.map(option => {
      const diffs = [];
      compare(expected, option, keys, false, diffs);
      return diffs;
    });
    if (attempts.some(diffs => diffs.length === 0)) return;
    const closest = attempts.reduce((a, b) => (b.length < a.length ? b : a));
    out.push({ keys, note: `none of the ${found.anyOf.length} anyOf options matches exactly; the closest differs at:` });
    out.push(...closest);
    return;
  }

  if (isObject(expected) && isObject(found)) {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(found)])) {
      compare(expected[key], found[key], [...keys, key], hubSuperset, out);
    }
    return;
  }
  out.push({ keys, expected, found });
}

// `Initiation.Creditor[].CreditorAccount › required` from the raw key path.
function renderPath(keys) {
  let field = '';
  const keywords = [];
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] === 'properties' && i + 1 < keys.length) {
      if (keywords.length) { field += ` › ${keywords.join('.')}`; keywords.length = 0; }
      field += `${field ? '.' : ''}${keys[++i]}`;
    } else if (keys[i] === 'items' && !keywords.length) {
      field += '[]';
    } else {
      keywords.push(keys[i]);
    }
  }
  const tail = keywords.length ? ` › ${keywords.join('.')}` : '';
  return `${field || '<root>'}${tail}`;
}

const show = v => (v === undefined ? '(none)' : JSON.stringify(v).slice(0, 300));

function renderDiffs(diffs) {
  return diffs.map(d => (d.note
    ? `  ${renderPath(d.keys)}: ${d.note}`
    : `  ${renderPath(d.keys)}\n      Standards: ${show(d.expected)}\n      found:     ${show(d.found)}`)).join('\n');
}

const docCache = new Map();
function loadDoc(filePath) {
  if (!docCache.has(filePath)) docCache.set(filePath, YAML.parse(fs.readFileSync(filePath, 'utf8')));
  return docCache.get(filePath);
}

// Resolve everything up front so each `it` is a cheap assertion on the result.
// Each line is compared as at its end, so the newest revision of every spec is used.
const lines = standardsLinesFrom(FIRST_LINE).map(line => {
  const canonicalPath = findEffectiveSpec(CANONICAL.category, CANONICAL.file, line.at);
  const canonicalSchemas = canonicalPath && loadDoc(canonicalPath)?.components?.schemas;
  const canonical = canonicalSchemas?.[CANONICAL.schema]
    ? { filePath: canonicalPath, pii: loadPii(canonicalSchemas, CANONICAL.schema) }
    : { error: canonicalPath
      ? `schema ${CANONICAL.schema} not found in ${relativeToRepo(canonicalPath)}`
      : `no copy of ${CANONICAL.file} is effective as at Standards ${line.label}` };

  const surfaces = SURFACES.map(surface => {
    const filePath = findEffectiveSpec(surface.category, surface.file, line.at);
    return { ...surface, filePath };
  });

  return { ...line, canonical, surfaces };
});

describe('Domestic PII matches Standards PAR across consent and payment specs ' +
  `(v${FIRST_LINE.major}.${FIRST_LINE.minor} onwards)`, () => {
  it(`finds Standards lines from v${FIRST_LINE.major}.${FIRST_LINE.minor} onwards`, () => {
    assert.ok(lines.length > 0, `No dist/standards folders found from v${FIRST_LINE.major}.${FIRST_LINE.minor} onwards`);
  });

  for (const line of lines) {
    describe(line.label, () => {
      it(`locates the ${CANONICAL.label} Domestic PII, whose Initiation holds only DebtorAccount and Creditor[]`, () => {
        assert.ok(!line.canonical.error, line.canonical.error);
        const initiation = line.canonical.pii.properties?.Initiation;
        const fields = Object.keys(initiation?.properties || {});
        const unmapped = fields.filter(f => f !== 'DebtorAccount' && f !== 'Creditor');
        assert.ok(
          initiation?.properties?.Creditor?.type === 'array' && initiation.properties.Creditor.items,
          `${CANONICAL.schema}: expected Initiation.Creditor to be an array — the payment-shape mapping depends on it`
        );
        assert.deepStrictEqual(
          unmapped, [],
          `${CANONICAL.schema}: Initiation has field(s) ${unmapped.join(', ')} beyond DebtorAccount and Creditor. ` +
          `Decide how they map onto the POST /payments Initiation and update asPaymentShape in this test.`
        );
      });

      for (const s of line.surfaces) {
        const name = s.filePath ? relativeToRepo(s.filePath) : `${s.category}/${s.file}`;

        it(`${s.label} (${name}) matches ${CANONICAL.label}`, t => {
          if (!s.filePath) {
            t.skip(`no ${s.category} copy of ${s.file} is effective as at ${line.label}`);
            return;
          }
          assert.ok(!line.canonical.error, `${CANONICAL.label} Domestic PII could not be loaded — see earlier test`);

          const doc = loadDoc(s.filePath);
          const schemas = doc?.components?.schemas || {};
          const offered = piiBranches(doc);
          const decodedOffered = [...offered].filter(n => !/JWE/.test(n)).sort();

          assert.ok(
            schemas[s.schema],
            `${name} does not define ${s.schema}, so it has no decoded Domestic PII to compare.\n` +
            `Its PersonalIdentifiableInformation offers these decoded form(s): ` +
            `${decodedOffered.join(', ') || '(none)'}.\n` +
            `Add ${s.schema}, matching ${CANONICAL.label} ` +
            `(${relativeToRepo(line.canonical.filePath)} :: ${CANONICAL.schema}), and offer it from ` +
            `PersonalIdentifiableInformation.`
          );
          assert.ok(
            offered.has(s.schema),
            `${name} defines ${s.schema} but no PersonalIdentifiableInformation property offers it. ` +
            `Decoded forms offered: ${decodedOffered.join(', ') || '(none)'}.`
          );

          const expected = s.shape === PAYMENT ? asPaymentShape(line.canonical.pii) : line.canonical.pii;
          const diffs = [];
          compare(expected, loadPii(schemas, s.schema), [], Boolean(s.hubSuperset), diffs);
          if (diffs.length === 0) return;

          const mapping = s.shape === PAYMENT
            ? ', with Initiation as a single Creditor[] item and no DebtorAccount'
            : '';
          assert.fail(
            `${name} :: ${s.schema} does not match ${CANONICAL.label} ` +
            `(${relativeToRepo(line.canonical.filePath)} :: ${CANONICAL.schema}${mapping}).\n` +
            `The Domestic PII is carried unchanged from the TPP to the LFI, so every spec on that path must ` +
            `accept exactly the same content.\n` +
            `${diffs.filter(d => !d.note).length} difference(s):\n${renderDiffs(diffs)}`
          );
        });
      }
    });
  }
});
