// packages/calendar/lib/integration-envelope.js
//
// Envelope comum de eventos ThinkIac — Tasks + Calendar + Flows (Fase 1).
//
// CONTRATO CANÓNICO (especificação "Tasks + Calendar + Flows", seção 3).
// Este módulo é propositalmente PURO (só depende de node:crypto): a mesma
// lógica existe, idêntica, nos pacotes tasks e flows. Não existe hoje no
// runtime um mecanismo de dependência compartilhada entre pacotes — cada
// pacote só importa 'logos' e arquivos relativos — por isso o contrato é
// duplicado verbatim em cada repo em vez de viver num 4º pacote. Se o
// runtime passar a suportar dependências compartilhadas, este é o módulo
// a extrair para um pacote generalizado de contratos (ver README).
//
// Regras:
//   - Todo evento do catálogo usa o envelope abaixo; consumidores ignoram
//     campos desconhecidos; `version` só sobe em mudança incompatível.
//   - `changedFields` é obrigatório em eventos `updated`.
//   - Horários sempre em ISO 8601 com fuso.
//   - `idempotencyKey` identifica a emissão: reentrega do mesmo evento tem
//     a mesma chave e não pode duplicar efeitos no consumidor. Em `updated`
//     a chave leva um fingerprint do conteúdo, senão dois updates diferentes
//     do mesmo evento seriam indistinguíveis de uma reentrega.

import { createHash, randomUUID } from 'node:crypto';

export const CONTRACT_VERSION = 1;
export const INTEGRATION_PACKAGE = 'calendar';

/* Catálogo da especificação (seção 3) que pertence a este pacote. Os outros
 * cinco eventos do catálogo (tasks:*, flows:*) são emitidos pelos pacotes
 * donos e apenas consumidos aqui. */
export const CATALOG_EVENTS = {
  created: 'calendar:event.created',
  updated: 'calendar:event.updated',
  deleted: 'calendar:event.deleted',
};

/* Nomes legados que este pacote já emitia antes da Fase 1. Continuam sendo
 * emitidos, com o payload plano ORIGINAL (sem envelope), para não quebrar
 * consumidores existentes (tap do Flows, triggers, SSE). O envelope vai
 * apenas nos nomes do catálogo — a migração é aditiva. */
export const LEGACY_EVENTS = {
  created: 'calendar:created',
  updated: 'calendar:updated',
  deleted: 'calendar:deleted',
};

/* Fingerprint determinístico de um conteúdo: a mesma emissão gera a mesma
 * chave; um conteúdo diferente gera outra. */
export function fingerprint(value) {
  const json = JSON.stringify(value ?? null);
  return createHash('sha256').update(json).digest('hex').slice(0, 12);
}

/* Formato da especificação: `<pacote>:<entityId>:<ação>:<versão>`.
 * Ex.: `calendar:event_123:created:1`. Em `updated`, o fingerprint do
 * conteúdo diferencia um update novo de uma reentrega do mesmo update. */
export function idempotencyKeyFor(name, entityId, { fingerprint: fp } = {}) {
  const action = String(name).split('.').pop();
  const base = `${INTEGRATION_PACKAGE}:${entityId}:${action}:${CONTRACT_VERSION}`;
  return fp ? `${base}:${fp}` : base;
}

/* Monta o envelope completo. `actor`/`correlationId`/`idempotencyKey` podem
 * ser propagados de um evento de origem (mesma cadeia de causalidade);
 * sem eles, valores novos são gerados. `actor.id` é 'unknown' quando o
 * runtime não informa a identidade de quem disparou a ação — o runtime
 * hoje não passa contexto de autenticação para tools/rotas. */
export function buildEnvelope({
  name,
  entityId,
  data = {},
  actor,
  correlationId,
  idempotencyKey,
  occurredAt,
}) {
  return {
    id: `evt_${randomUUID()}`,
    name,
    version: CONTRACT_VERSION,
    occurredAt: occurredAt ?? new Date().toISOString(),
    source: { package: INTEGRATION_PACKAGE, entityId },
    actor: actor ?? { type: 'user', id: 'unknown' },
    correlationId: correlationId ?? `corr_${randomUUID()}`,
    idempotencyKey: idempotencyKey ?? idempotencyKeyFor(name, entityId),
    data,
  };
}

/* Duck-type do envelope: distingue um evento do catálogo (envelope) de um
 * evento legado (payload plano), sem depender do nome. */
export function isIntegrationEnvelope(value) {
  return !!value
    && typeof value === 'object'
    && typeof value.id === 'string'
    && typeof value.name === 'string'
    && typeof value.version === 'number'
    && typeof value.occurredAt === 'string'
    && !!value.source
    && typeof value.source.package === 'string'
    && !!value.data
    && typeof value.data === 'object';
}
