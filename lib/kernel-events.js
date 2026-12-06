// packages/calendar/lib/kernel-events.js
//
// Contrato canônico de eventos do Lógos (kernel) — Fase 3.
//
// Este módulo é APENAS um re-export: o envelope, o catálogo do perfil,
// os builders, a validação e o dedupe vivem no kernel (pacote `logos`,
// ThinkIac/ThinkIac#83) e são definidos uma só vez. Nada aqui define lógica
// de envelope — se este arquivo diverge do kernel, o erro é dele, não do
// contrato. Ele existe por dois motivos:
//   1. dar ao pacote UM ponto de contato com o contrato do kernel, em vez
//      de cada consumidor importar de 'logos' com a lista completa;
//   2. derivar os mapas de nomes deste pacote (CATALOG_EVENTS /
//      LEGACY_EVENTS) do catálogo do perfil no boot, para que um nome fora do
//      catálogo falhe aqui, não num dispatch em produção.
//
// Substitui lib/integration-envelope.js (Fase 1), APAGADO nesta fase: a
// cópia duplicada do envelope não existe mais neste repo. A lista de
// re-exports abaixo é a superfície do contrato que este pacote usa — o
// envelope, os builders, a validação e o catálogo dinâmico do perfil
// (`getEventCatalog`, `catalogEntryFor`, exportados pelo pacote `logos`
// desde ThinkIac/ThinkIac#83, commit 53167f58). O catálogo não é mais uma
// lista fixa: o kernel o monta no boot a partir dos manifestos dos pacotes
// instalados.

import {
  buildCanonicalEvent,
  getEventCatalog,
  validateCanonicalEvent,
} from 'logos';

// Sem o envelope do kernel (pacote `logos` anterior ao PR #83), este módulo
// falha no carregamento com uma mensagem explícita — melhor que falhar com
// `undefined` no primeiro evento (mesmo guard do adaptador do Flows).
const MISSING = [
  ['getEventCatalog', getEventCatalog],
  ['buildCanonicalEvent', buildCanonicalEvent],
  ['validateCanonicalEvent', validateCanonicalEvent],
].filter(([, value]) => value === undefined).map(([name]) => name);
if (MISSING.length) {
  throw new Error(
    `[calendar] pacote logos sem o envelope canônico do kernel (falta: ${MISSING.join(', ')}). `
    + 'O Calendar (Fase 3) exige o Lógos com ThinkIac/ThinkIac#83 aplicado.',
  );
}

export {
  EVENT_ENVELOPE_VERSION,
  EventCatalog,
  LEGACY_EVENT_NAMES,
  EventDedupe,
  buildCanonicalEvent,
  buildExecutionFailedEvent,
  canonicalNameForLegacy,
  catalogEntryFor,
  diffChangedFields,
  eventAction,
  fingerprint,
  getEventCatalog,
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

/* Nomes do catálogo que pertencem a este pacote, derivados do catálogo do
 * perfil no boot (ordem de registro — a ordem não é parte do contrato). Um
 * nome fora do catálogo não aparece aqui — e buildCanonicalEvent recusa
 * emiti-lo. Como o kernel monta o catálogo no boot e pode trocá-lo por
 * ativação tardia, os mapas são VISÕES VIVAS de getEventCatalog().entries()
 * (mesmo padrão do adaptador do Flows): cada leitura deriva de novo, sem
 * instantâneo do import. Um perfil sem Calendar não tem `calendar:event.*`
 * aqui (nem no kernel). */
function calendarCatalogEntries() {
  return getEventCatalog().entries().filter((entry) => entry.package === 'calendar');
}

function deriveMap(pick) {
  return Object.fromEntries(calendarCatalogEntries().map((entry) => [entry.action, pick(entry)]));
}

// Visão viva de um mapa (Proxy sobre um objeto vazio): cada leitura —
// `CATALOG_EVENTS.created`, `Object.values(CATALOG_EVENTS)` — deriva de
// novo do kernel, então ativações tardias e trocas de perfil aparecem sem
// recarregar o módulo.
function liveMap(pick) {
  return new Proxy(Object.create(null), {
    get(_target, prop) { return deriveMap(pick)[prop]; },
    has(_target, prop) { return prop in deriveMap(pick); },
    ownKeys() { return Object.keys(deriveMap(pick)); },
    getOwnPropertyDescriptor(_target, prop) {
      const value = deriveMap(pick)[prop];
      return value === undefined
        ? undefined
        : { value, writable: false, enumerable: true, configurable: true };
    },
  });
}

export const CATALOG_EVENTS = liveMap((entry) => entry.name);

export const LEGACY_EVENTS = liveMap((entry) => entry.legacy);
