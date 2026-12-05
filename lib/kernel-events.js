// packages/calendar/lib/kernel-events.js
//
// Contrato canônico de eventos do Lógos (kernel) — Fase 3.
//
// Este módulo é APENAS um re-export: o envelope, o catálogo selado, os
// builders, a validação e o dedupe vivem no kernel (pacote `logos`,
// ThinkIac/ThinkIac#83) e são definidos uma só vez. Nada aqui define lógica
// de envelope — se este arquivo diverge do kernel, o erro é dele, não do
// contrato. Ele existe por dois motivos:
//   1. dar ao pacote UM ponto de contato com o contrato do kernel, em vez
//      de cada consumidor importar de 'logos' com a lista completa;
//   2. derivar os mapas de nomes deste pacote (CATALOG_EVENTS /
//      LEGACY_EVENTS) do catálogo selado do kernel, para que um nome fora do
//      catálogo falhe aqui, não num dispatch em produção.
//
// Substitui lib/integration-envelope.js (Fase 1), APAGADO nesta fase: a
// cópia duplicada do envelope não existe mais neste repo. A lista de
// re-exports abaixo é exatamente a superfície que o pacote `logos` exporta
// de ./kernel/event-envelope — nem mais, nem menos (ex.: catalogEntryFor
// existe no módulo do kernel, mas NÃO é exportado pelo pacote `logos`).

import { CANONICAL_EVENT_CATALOG } from 'logos';

export {
  CANONICAL_EVENT_CATALOG,
  EVENT_ENVELOPE_VERSION,
  LEGACY_EVENT_NAMES,
  EventDedupe,
  buildCanonicalEvent,
  buildExecutionFailedEvent,
  canonicalNameForLegacy,
  diffChangedFields,
  eventAction,
  fingerprint,
  idempotencyKeyFor,
  isCanonicalEnvelope,
  isCanonicalEventName,
  isCanonicalEventShape,
  isLegacyEventName,
  legacyNameForCanonical,
  matchesChangedFields,
  newCorrelationId,
  newEventId,
  normalizeActor,
  shouldDeliverToFlow,
  validateCanonicalEvent,
  validateManifestEvents,
} from 'logos';

/* Nomes do catálogo que pertencem a este pacote, derivados do catálogo
 * selado do kernel (ordem do catálogo: created, updated, deleted). Um nome
 * fora do catálogo não aparece aqui — e buildCanonicalEvent recusa
 * emiti-lo. */
const CALENDAR_CATALOG = CANONICAL_EVENT_CATALOG.filter(
  (entry) => entry.package === 'calendar',
);

export const CATALOG_EVENTS = Object.freeze(
  Object.fromEntries(CALENDAR_CATALOG.map((entry) => [entry.action, entry.name])),
);

export const LEGACY_EVENTS = Object.freeze(
  Object.fromEntries(CALENDAR_CATALOG.map((entry) => [entry.action, entry.legacy])),
);
