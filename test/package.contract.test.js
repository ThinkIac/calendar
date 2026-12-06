import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('..', import.meta.url);

test('Calendar uses a consistent package identity', async () => {
  const [manifest, index, api, schema] = await Promise.all([
    readFile(new URL('package.json', root), 'utf8'),
    readFile(new URL('index.js', root), 'utf8'),
    readFile(new URL('views/lib/api.js', root), 'utf8'),
    readFile(new URL('schema.prisma', root), 'utf8'),
  ]);

  const pkg = JSON.parse(manifest);
  assert.equal(pkg.name, 'calendar');
  assert.deepEqual(pkg.manifest.iconPreset, { pack: 'lucide', name: 'Calendar' });
  assert.equal(pkg.manifest.menu.icon, undefined);
  assert.match(index, /getProxy\('calendar'\)/);
  // O nome legado continua existindo — agora via LEGACY_EVENTS, emitido por
  // emitIntegrationEvent junto com o nome do catálogo (Fase 1, contrato no
  // kernel desde a Fase 3). O literal 'calendar:created' vive no catálogo
  // selado do kernel e é coberto pelo teste de integração
  // (Object.values(LEGACY_EVENTS)).
  assert.match(index, /LEGACY_EVENTS\.created/);
  assert.match(index, /from '\.\/lib\/kernel-events\.js'/);
  assert.doesNotMatch(index, /from '\.\/lib\/integration-envelope\.js'/);
  assert.match(index, /@register_tool calendar_createEvent/);
  assert.match(api, /const BASE = '\/calendar'/);

  // Fase 1 (integração Tasks + Calendar + Flows, contrato no kernel desde
  // a Fase 3): envelope canônico nos nomes do catálogo, sem renomear os
  // eventos legados, e modelo compartilhado.
  assert.match(index, /catalogName: CATALOG_EVENTS\.created/);
  assert.match(index, /catalogName: CATALOG_EVENTS\.updated/);
  assert.match(index, /catalogName: CATALOG_EVENTS\.deleted/);
  // Kernel anterior ao #83: o bus valida o payload contra o payloadSchema
  // plano — o envelope seria recusado com `$.eventId is required`. O
  // emissor despacha o `data` plano nesse kernel (HAS_KERNEL_ENVELOPE
  // exportado por lib/kernel-events.js) e o envelope só com o kernel novo.
  assert.match(index, /HAS_KERNEL_ENVELOPE/);
  assert.match(index, /if \(!HAS_KERNEL_ENVELOPE\)/);
  assert.match(index, /await dispatchEvent\(catalogName, data\)/);
  assert.match(index, /LEGACY_EVENTS\.created/);
  assert.match(index, /wireTaskSubscriptions\(\)/);
  assert.match(schema, /kind\s+String/);
  assert.match(schema, /sourceTaskId\s+String\?/);
  assert.match(schema, /originFlowId\s+String\?/);
  assert.match(schema, /model IntegrationInbox/);
});
