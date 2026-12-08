const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const YAML = require('yaml');
const { standardsLinesFrom, findEffectiveSpec, relativeToRepo } = require('../helpers');

// Identifiers that the LFI mints and the API Hub carries unchanged to the TPP.
//
// The Standards schema for each identifier is the TPP-facing contract. A value
// that is valid at one hop must be valid at the next, so every place the
// identifier appears must constrain it the same way. Otherwise an LFI can supply
// an identifier that the Hub then hands to the TPP in breach of the Standards.
//
// Account identifier
//   LFI → Consent Manager       patches `accountIds` onto the authorised consent
//   Hub → LFI (Ozone Connect)   consent events / CAAP operations carry `accountIds`
//   LFI → Hub (Ozone Connect)   `id` on GET /accounts, `accountId` on balances,
//                               transactions, standing orders, ...
//   Hub → TPP (Standards)       `AccountId` on GET /accounts and every
//                               /accounts/{AccountId}/* resource
//
//   Account Opening mints the same identifier for a newly opened account: the LFI
//   returns it on the service-initiation response, the TPP polls
//   /accounts/{AccountId}/status with it, account-opening webhook events carry it,
//   and it is the value the TPP later meets through Bank Data Sharing.
//
// Payment identifier
//   LFI → Hub (Ozone Connect)   `data.id` on the POST /payments response; the Hub
//                               calls GET /payments/{paymentId} with it
//   LFI → Consent Manager       PATCH /payment-log/{id} reports the payment's status,
//                               and GET /payment-log returns it as `paymentId`
//   Hub → TPP (Standards)       `PaymentId` on the payment response, on
//                               GET /payments/{PaymentId} and in payment webhook events
//
//   Each payment within a Bulk and Batch Payment has its own payment identifier
//   (`paymentId` in `instructions`).
//
// Bulk payment identifier (v2.2 onwards)
//   LFI → Hub (Ozone Connect)   `data.id` on the POST /bulk-payments response; the Hub
//                               calls GET /bulk-payments/{bulkPaymentId} with it
//   Hub → TPP (Standards)       `BulkPaymentId` on the response and on
//                               GET /bulk-payments/{BulkPaymentId}
//
// Scope: every Standards line from each identifier's first line onwards, each
// compared with the api-hub / ozone-connect specs effective for the same line.

const IDENTIFIERS = [
  {
    title: 'Account identifier',
    plural: 'Account identifiers',
    firstLine: { major: 2, minor: 1 },
    // The canonical format: the TPP-facing Standards schema.
    canonical: { category: 'standards', file: 'uae-account-information-openapi.yaml', schema: 'AccountId' },
    // Properties and parameters named AccountId / accountId / accountIds.
    names: /^accountIds?$/i,
    // Fields that carry the identifier as a bare `id`, and parameters that carry it
    // under another name, matched on the location this test reports for them.
    aliases: [
      /(^|\.)CbuaeAccount\.id$/, // the Ozone Connect account resource
    ],
    // Parameters whose value is a comma-separated list of identifiers. A
    // per-identifier length cannot be expressed on them, so they are out of scope.
    listParameters: ['query:accountIds'],
    // Every spec the identifier passes through. Identifiers are discovered by name
    // within each file, so new endpoints are covered without editing this list.
    surfaces: [
      {
        category: 'standards',
        file: 'uae-account-information-openapi.yaml',
        role: 'the TPP receives account identifiers here, including fields not built on the shared AccountId schema',
      },
      {
        category: 'api-hub',
        file: 'uae-api-hub-consent-manager-openapi.yaml',
        role: 'the LFI patches accountIds onto the consent here',
      },
      {
        category: 'ozone-connect',
        file: 'uae-ozone-connect-bank-data-sharing-openapi.yaml',
        role: 'the LFI returns account resources to the Hub here',
      },
      {
        category: 'ozone-connect',
        file: 'uae-ozone-connect-consent-events-actions-openapi.yaml',
        role: 'the Hub delivers the consent, with its accountIds, to the LFI here',
      },
      {
        category: 'ozone-connect',
        file: 'uae-ozone-connect-caap-operations-openapi.yaml',
        role: 'CAAP consent operations carry accountIds here',
      },
      {
        category: 'standards',
        file: 'uae-account-opening-service-initiation-openapi.yaml',
        role: 'the TPP receives the identifier of a newly opened account here, and polls its status with it',
      },
      {
        category: 'standards',
        file: 'uae-webhook-template-openapi.yaml',
        role: 'account-opening event notifications deliver the new account identifier to the TPP here',
      },
      {
        category: 'ozone-connect',
        file: 'uae-ozone-connect-bank-service-initiation-openapi.yaml',
        role: 'the LFI returns the identifier of a newly opened account to the Hub here',
      },
    ],
  },
  {
    title: 'Payment identifier',
    plural: 'Payment identifiers',
    firstLine: { major: 2, minor: 1 },
    canonical: { category: 'standards', file: 'uae-bank-initiation-openapi.yaml', schema: 'AEPaymentId' },
    // Properties and parameters named PaymentId / paymentId.
    names: /^paymentIds?$/i,
    aliases: [
      /^AEPaymentIdResponse\.data\.id$/, // the Ozone Connect payment resource
      /(^|\.)paymentResponse\.id$/, // the LFI's payment response, as kept in the payment log (v2.1)
      /^CbuaePaymentLogPaymentResponse\w*\.id$/, // the same, one schema per rail and status (v2.2)
      /^PATCH \/payment-log\/\{id\} › path parameter id$/, // the LFI reports a payment's status by its id
    ],
    listParameters: [],
    surfaces: [
      {
        category: 'standards',
        file: 'uae-bank-initiation-openapi.yaml',
        role: 'the TPP receives the PaymentId here, and retrieves the payment with it',
      },
      {
        category: 'standards',
        file: 'uae-webhook-template-openapi.yaml',
        role: 'payment event notifications deliver the PaymentId to the TPP here',
      },
      {
        category: 'api-hub',
        file: 'uae-api-hub-consent-manager-openapi.yaml',
        role: 'the LFI reports the status of a payment against its PaymentId here, and the payment log returns it',
      },
      {
        category: 'ozone-connect',
        file: 'uae-ozone-connect-bank-service-initiation-openapi.yaml',
        role: 'the LFI returns the PaymentId it minted to the Hub here, and the Hub retrieves the payment with it',
      },
    ],
  },
  {
    title: 'Bulk payment identifier',
    plural: 'Bulk payment identifiers',
    firstLine: { major: 2, minor: 2 },
    canonical: { category: 'standards', file: 'uae-bank-initiation-openapi.yaml', schema: 'AEBulkPaymentId' },
    // Properties and parameters named BulkPaymentId / bulkPaymentId.
    names: /^bulkPaymentIds?$/i,
    aliases: [
      /^AEFilePaymentIdResponse\.data\.id$/, // the Ozone Connect Bulk and Batch Payment resource
    ],
    listParameters: [],
    surfaces: [
      {
        category: 'standards',
        file: 'uae-bank-initiation-openapi.yaml',
        role: 'the TPP receives the BulkPaymentId here, and retrieves the Bulk and Batch Payment with it',
      },
      {
        category: 'ozone-connect',
        file: 'uae-ozone-connect-bank-service-initiation-openapi.yaml',
        role: 'the LFI returns the BulkPaymentId it minted to the Hub here, and the Hub retrieves the payment with it',
      },
    ],
  },
];

// The keywords that define the identifier's format.
const COMPARED_KEYWORDS = ['type', 'format', 'pattern', 'minLength', 'maxLength'];

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
const COMPOSITION = new Set(['allOf', 'anyOf', 'oneOf']);

function deref(doc, ref) {
  if (!ref.startsWith('#/')) throw new Error(`Non-local $ref not supported: ${ref}`);
  const target = ref.slice(2).split('/')
    .map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((node, key) => (node == null ? node : node[key]), doc);
  if (target === undefined) throw new Error(`Unresolvable $ref ${ref}`);
  return target;
}

// The format keywords a schema resolves to, following $ref and allOf. An array
// of identifiers (e.g. `accountIds`) is judged by its items.
function resolveFormat(doc, schema) {
  const via = [];
  const constraints = {};
  const collect = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 20) return;
    if (typeof node.$ref === 'string') {
      via.push(node.$ref.replace(/^#\/components\/schemas\//, ''));
      collect(deref(doc, node.$ref), depth + 1);
      return;
    }
    for (const k of [...COMPARED_KEYWORDS, 'items']) {
      if (node[k] !== undefined && constraints[k] === undefined) constraints[k] = node[k];
    }
    for (const part of node.allOf || []) collect(part, depth + 1);
  };
  collect(schema, 0);

  if (constraints.type === 'array' && constraints.items) {
    const inner = resolveFormat(doc, constraints.items);
    return { constraints: inner.constraints, via: [...via, ...inner.via], isArray: true };
  }
  delete constraints.items;
  return { constraints, via, isArray: false };
}

// "GET /accounts/{accountId}" for keys under `paths`; the component name otherwise.
function locationHead(keys) {
  if (keys[0] === 'paths') {
    const isOperation = HTTP_METHODS.has(String(keys[2]));
    return isOperation
      ? { head: `${String(keys[2]).toUpperCase()} ${keys[1]}`, rest: keys.slice(3), isPath: true }
      : { head: String(keys[1]), rest: keys.slice(2), isPath: true };
  }
  if (keys[0] === 'components') return { head: String(keys[2]), rest: keys.slice(3), isPath: false };
  return { head: keys.join('/'), rest: [], isPath: false };
}

// Renders the keys below the head as a readable field path, e.g.
// `200 response › data[].accountId`.
function renderFieldPath(rest) {
  let context = null;
  const parts = [];
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (k === 'properties' || k === 'content' || k === 'schema') continue;
    if (COMPOSITION.has(k)) { i++; continue; }
    if (typeof k === 'string' && k.includes('/')) continue; // media type
    if (k === 'responses') { context = `${rest[++i]} response`; continue; }
    if (k === 'requestBody') { context = 'request body'; continue; }
    if (k === 'items' && parts.length) { parts[parts.length - 1] += '[]'; continue; }
    parts.push(String(k));
  }
  return [context, parts.join('.')].filter(Boolean).join(' › ');
}

function propertyLabel(keys) {
  const { head, rest, isPath } = locationHead(keys);
  const field = renderFieldPath(rest);
  if (!field) return head;
  return isPath ? `${head} › ${field}` : `${head}.${field}`;
}

function parameterLabel(keys, param) {
  const { head, isPath } = locationHead(keys);
  const where = isPath ? head : `#/components/parameters/${head}`;
  return `${where} › ${param.in} parameter ${param.name}`;
}

// Every occurrence of an identifier in a spec:
//   - properties and parameters whose name matches `names`, where they are defined;
//   - properties named `id` whose location matches an alias;
//   - parameters with another name whose location matches an alias, where they are used.
function findIdentifiers(doc, identifier) {
  const found = [];
  const listParameters = new Set(identifier.listParameters);
  const isAlias = label => identifier.aliases.some(rx => rx.test(label));

  const visit = (node, keys) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((n, i) => visit(n, [...keys, i]));
      return;
    }

    if (typeof node.name === 'string' && typeof node.in === 'string' && identifier.names.test(node.name)
      && !listParameters.has(`${node.in}:${node.name}`)) {
      found.push({ label: parameterLabel(keys, node), schema: node.schema });
    }

    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      for (const [name, schema] of Object.entries(node.properties)) {
        if (identifier.names.test(name)) {
          found.push({ label: propertyLabel([...keys, 'properties', name]), schema });
        } else if (name === 'id') {
          const label = propertyLabel([...keys, 'properties', name]);
          if (isAlias(label)) found.push({ label, schema });
        }
      }
    }

    for (const [k, v] of Object.entries(node)) {
      if (k === 'example' || k === 'examples') continue;
      visit(v, [...keys, k]);
    }
  };
  visit(doc, []);

  for (const [route, item] of Object.entries(doc.paths || {})) {
    for (const [method, operation] of Object.entries(item || {})) {
      if (!HTTP_METHODS.has(method)) continue;
      for (const raw of [...(item.parameters || []), ...(operation.parameters || [])]) {
        const param = typeof raw?.$ref === 'string' ? deref(doc, raw.$ref) : raw;
        if (!param || typeof param.name !== 'string' || identifier.names.test(param.name)) continue;
        const label = `${method.toUpperCase()} ${route} › ${param.in} parameter ${param.name}`;
        if (isAlias(label)) found.push({ label, schema: param.schema });
      }
    }
  }

  return found;
}

const show = v => (v === undefined ? 'none' : JSON.stringify(v));
const describeFormat = c => COMPARED_KEYWORDS.filter(k => c[k] !== undefined).map(k => `${k}=${show(c[k])}`).join(', ');

function differences(expected, actual) {
  return COMPARED_KEYWORDS
    .filter(k => JSON.stringify(expected[k]) !== JSON.stringify(actual[k]))
    .map(k => `${k}: expected ${show(expected[k])}, found ${show(actual[k])}`);
}

const docCache = new Map();
function loadDoc(filePath) {
  if (!docCache.has(filePath)) docCache.set(filePath, YAML.parse(fs.readFileSync(filePath, 'utf8')));
  return docCache.get(filePath);
}

// Resolve everything up front so each `it` is a cheap assertion on the result.
// Each line is compared as at its end, so the newest revision of every spec is used.
function resolveLines(identifier) {
  const { canonical: source } = identifier;
  return standardsLinesFrom(identifier.firstLine).map(line => {
    const canonicalPath = findEffectiveSpec(source.category, source.file, line.at);
    let canonical;
    if (!canonicalPath) {
      canonical = { error: `no copy of ${source.file} is effective as at Standards ${line.label}` };
    } else {
      const schema = loadDoc(canonicalPath)?.components?.schemas?.[source.schema];
      canonical = schema
        ? { filePath: canonicalPath, ...resolveFormat(loadDoc(canonicalPath), schema) }
        : { error: `schema ${source.schema} not found in ${relativeToRepo(canonicalPath)}` };
    }

    const surfaces = identifier.surfaces.map(surface => {
      const filePath = findEffectiveSpec(surface.category, surface.file, line.at);
      if (!filePath) {
        return { surface, missing: `no ${surface.category} copy of ${surface.file} is effective as at ${line.label}` };
      }
      const doc = loadDoc(filePath);
      const identifiers = findIdentifiers(doc, identifier).map(id => ({ ...id, ...resolveFormat(doc, id.schema) }));
      return { surface, filePath, identifiers };
    });

    return { ...line, canonical, surfaces };
  });
}

for (const identifier of IDENTIFIERS) {
  const { title, plural, firstLine, canonical: { schema: schemaName } } = identifier;
  const since = `v${firstLine.major}.${firstLine.minor}`;
  const lines = resolveLines(identifier);

  describe(`${title} format matches Standards ${schemaName} (${since} onwards)`, () => {
    it(`finds Standards lines from ${since} onwards`, () => {
      assert.ok(lines.length > 0, `No dist/standards folders found from ${since} onwards`);
    });

    for (const line of lines) {
      describe(line.label, () => {
        it(`locates the Standards ${schemaName} schema`, () => {
          assert.ok(!line.canonical.error, line.canonical.error);
          assert.strictEqual(
            line.canonical.constraints.type, 'string',
            `${relativeToRepo(line.canonical.filePath)} :: ${schemaName} is not a string schema`
          );
        });

        for (const s of line.surfaces) {
          const name = s.filePath ? relativeToRepo(s.filePath) : `${s.surface.category}/${s.surface.file}`;

          it(`${name} matches Standards ${schemaName}`, t => {
            if (s.missing) {
              t.skip(s.missing);
              return;
            }
            assert.ok(!line.canonical.error, `Standards ${schemaName} could not be loaded — see earlier test`);
            assert.ok(
              s.identifiers.length > 0,
              `No ${plural.toLowerCase()} found in ${name}. Has the field been renamed? Update \`names\` or ` +
              `\`aliases\` for the ${title.toLowerCase()} in this test.`
            );

            const expected = line.canonical.constraints;
            const failures = s.identifiers
              .map(id => ({ id, diffs: differences(expected, id.constraints) }))
              .filter(f => f.diffs.length > 0)
              .map(({ id, diffs }) => {
                const via = id.via.length ? `  (via ${id.via.join(' → ')})` : '';
                return `  ${id.label}${id.isArray ? ' items' : ''}${via}\n` +
                  diffs.map(d => `      ${d}`).join('\n');
              });

            if (failures.length === 0) return;

            assert.fail(
              `${plural} in ${name} do not match the Standards format ` +
              `(${relativeToRepo(line.canonical.filePath)} :: ${schemaName} — ${describeFormat(expected)}).\n` +
              `This matters because ${s.surface.role}. The identifier is carried unchanged from the LFI to the TPP, ` +
              `so every spec it passes through must constrain it the same way.\n` +
              `${failures.length} of ${s.identifiers.length} identifier(s) differ:\n${failures.join('\n')}`
            );
          });
        }
      });
    }
  });
}
