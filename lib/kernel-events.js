// packages/calendar/lib/kernel-events.js
//
// Contrato canônico de eventos do Lógos (kernel) — Fase 3, com fallback
// para kernels anteriores ao PR #83.
//
// REGRA: quando o kernel implantado tem o envelope (pacote `logos` com
// ThinkIac/ThinkIac#83 aplicado), TUDO abaixo delega para ele — o kernel
// continua sendo a única fonte do envelope, do catálogo do perfil e dos
// builders, exatamente como na Fase 3. Nada aqui define lógica de envelope
// nesse caso.
//
// FALLBACK (kernel < #83, ex.: o 2.0.0 implantado no thinkiac.cloud): o
// kernel não exporta `getEventCatalog`/`buildCanonicalEvent`/
// `validateCanonicalEvent`, e a versão anterior deste módulo LANÇAVA no
// import — o pacote inteiro nunca carregava (0 tools). Em vez de lançar,
// este módulo usa implementações locais fiéis ao kernel (portadas de
// `vendor/packages/logos/src/kernel/event-envelope.ts`, mesma forma do
// envelope v1, mesmos nomes, mesmos campos obrigatórios) e um catálogo
// local com os 8 eventos de Tasks/Calendar/Flows, como os pacotes os
// declaram. O envelope emitido no fallback tem a MESMA forma do emitido
// pelo kernel, então consumidores (Tasks, Flows) o leem igual — e quando o
// kernel for atualizado, a delegação assume sozinha, sem mudar o pacote.
//
// O fallback é temporário: quando o runtime do cloud for re-implantado a
// partir da main (follow-up), o kernel passa a ser a fonte e este caminho
// só existe como rede de segurança. Não remover o fallback sem antes
// garantir uma versão mínima do kernel no deploy.
//
// Este módulo continua sendo o ÚNICO ponto de contato do pacote com o
// contrato do kernel: os mapas de nomes deste pacote (CATALOG_EVENTS /
// LEGACY_EVENTS) derivam do catálogo (do kernel ou do fallback) no boot,
// para que um nome fora do catálogo falhe aqui, não num dispatch em
// produção. Substitui lib/integration-envelope.js (Fase 1), APAGADO na
// Fase 3: a cópia duplicada do envelope não existe mais neste repo.

import * as logos from 'logos';
import { createHash, randomUUID } from 'node:crypto';

/* O kernel tem o envelope quando exporta o trio central. Os demais
 * exports do envelope são verificados um a um na delegação abaixo — um
 * kernel parcial (só parte dos exports) cai no fallback nesses pontos.
 * A leitura passa por `logosExport`: o `logos` implantado é CJS compilado
 * e o lexer de named exports do Node nem sempre expõe cada nome no
 * namespace — o `default` (o próprio module.exports) sempre os tem. */
function logosExport(name) {
  const direct = logos[name];
  if (direct !== undefined) return direct;
  const def = logos.default;
  if (def && (typeof def === 'object' || typeof def === 'function') && def[name] !== undefined) return def[name];
  return undefined;
}

/* Exportado para os emissores do pacote: o bus do kernel anterior ao #83
 * valida o payload despachado contra o `payloadSchema` PLANO declarado no
 * contrato (`provides.eventSchemas`) — ele não conhece o envelope. Um
 * envelope despachado para `calendar:event.*` nesse kernel é recusado com
 * `$.eventId is required` (o `eventId` vive em `data`, não na raiz), e a
 * tool que emite devolve erro embora a escrita já tenha acontecido. Por
 * isso `emitIntegrationEvent` (index.js) despacha o `data` plano quando
 * este sinal é falso; com o envelope do kernel, despacha o envelope. */
export const HAS_KERNEL_ENVELOPE = typeof logosExport('getEventCatalog') === 'function'
  && typeof logosExport('buildCanonicalEvent') === 'function'
  && typeof logosExport('validateCanonicalEvent') === 'function';

/* ───────── Constantes e predicados puros (idênticos ao kernel) ───────── */

const EVENT_ENVELOPE_VERSION_LOCAL = 1;

/** `<pacote>:<entidade>.<ação>` — o `::` duplo não é sintaxe de evento do Lógos. */
const CANONICAL_EVENT_SHAPE = /^([a-z0-9][a-z0-9._-]*):([a-z0-9][a-z0-9._-]*)\.([a-z0-9][a-z0-9._-]+)$/;
/** ISO 8601 com fuso obrigatório (`Z` ou `±HH:MM`). */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const ACTOR_TYPES = new Set(['user', 'flow', 'system', 'agent']);

/**
 * Nome legado → nome canônico. `calendar:cancelled` é tratado como deleção.
 * Tabela de compatibilidade da transição, não definição de eventos.
 */
const LEGACY_EVENT_NAMES_LOCAL = Object.freeze({
  'tasks:created': 'tasks:task.created',
  'tasks:updated': 'tasks:task.updated',
  'tasks:completed': 'tasks:task.completed',
  'tasks:deleted': 'tasks:task.deleted',
  'calendar:created': 'calendar:event.created',
  'calendar:updated': 'calendar:event.updated',
  'calendar:deleted': 'calendar:event.deleted',
  'calendar:cancelled': 'calendar:event.deleted',
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Decompõe `<pacote>:<entidade>.<ação>`; null quando o nome não tem o formato. */
function parseCanonicalEventName(name) {
  const match = CANONICAL_EVENT_SHAPE.exec(name);
  if (!match) return null;
  return { package: match[1], entity: match[2], action: match[3] };
}

function isCanonicalEventShape(name) {
  return typeof name === 'string' && CANONICAL_EVENT_SHAPE.test(name);
}

function canonicalNameForLegacy(name) {
  return LEGACY_EVENT_NAMES_LOCAL[name] ?? null;
}

function isLegacyEventName(name) {
  return typeof name === 'string'
    && Object.prototype.hasOwnProperty.call(LEGACY_EVENT_NAMES_LOCAL, name);
}

/** Tradução reversa da tabela de legados (compatibilidade da transição). */
function legacyForCanonicalName(name) {
  for (const [legacy, canonical] of Object.entries(LEGACY_EVENT_NAMES_LOCAL)) {
    if (canonical === name) return legacy;
  }
  return null;
}

/* ───────── Catálogo local de fallback (os 8 eventos) ─────────
 * As declarações dos 8 eventos, como os pacotes as declaram (mesmos nomes,
 * mesmos campos obrigatórios e mesmos legados da Fase 1 — só mudou o dono:
 * antes, o kernel; agora, os pacotes). Espelha o teste de contrato do
 * kernel (`tests/event-envelope.test.ts`, THREE_PACKAGE_ENTRIES) e o
 * `provides.events` + `provides.eventSchemas` dos manifestos. */

const FALLBACK_ENTRIES = [
  { name: 'tasks:task.created', entity: 'task', action: 'created', legacy: 'tasks:created', data: ['taskId', 'title', 'status', 'dueAt', 'assigneeId', 'projectId'], optionalData: ['priority', 'calendarEventId', 'originFlowId'], description: 'Tarefa criada' },
  { name: 'tasks:task.updated', entity: 'task', action: 'updated', legacy: 'tasks:updated', data: ['taskId', 'changedFields', 'previous', 'current'], description: 'Campo do modelo compartilhado da tarefa mudou' },
  { name: 'tasks:task.completed', entity: 'task', action: 'completed', legacy: 'tasks:completed', data: ['taskId', 'title', 'completedAt', 'completedBy'], description: 'Tarefa concluída' },
  { name: 'tasks:task.deleted', entity: 'task', action: 'deleted', legacy: 'tasks:deleted', data: ['taskId', 'title'], description: 'Tarefa removida' },
  { name: 'calendar:event.created', entity: 'event', action: 'created', legacy: 'calendar:created', data: ['eventId', 'title', 'startsAt', 'endsAt', 'attendeeIds'], optionalData: ['sourceTaskId'], description: 'Evento criado' },
  { name: 'calendar:event.updated', entity: 'event', action: 'updated', legacy: 'calendar:updated', data: ['eventId', 'changedFields', 'previous', 'current'], description: 'Horário, título ou participantes mudaram' },
  { name: 'calendar:event.deleted', entity: 'event', action: 'deleted', legacy: 'calendar:deleted', data: ['eventId', 'title'], description: 'Evento removido' },
  { name: 'flows:execution.failed', entity: 'execution', action: 'failed', legacy: null, data: ['flowId', 'executionId', 'error', 'correlationId'], description: 'Flow esgotou os retries', idempotencyTemplate: '{package}:{data.flowId}:{action}:{data.executionId}' },
].map((entry) => ({ ...entry, package: entry.name.split(':')[0] }));

function sameStringList(left, right) {
  return left.length === right.length
    && [...left].sort().every((item, index) => item === [...right].sort()[index]);
}

function sameEntry(left, right) {
  return left.name === right.name
    && left.package === right.package
    && left.entity === right.entity
    && left.action === right.action
    && left.legacy === right.legacy
    && sameStringList(left.data, right.data)
    && (left.idempotencyTemplate ?? null) === (right.idempotencyTemplate ?? null);
}

function freezeEntry(entry) {
  return Object.freeze({
    ...entry,
    data: Object.freeze([...entry.data]),
    optionalData: entry.optionalData ? Object.freeze([...entry.optionalData]) : undefined,
  });
}

/**
 * Deriva a entrada de catálogo de um evento declarado no manifesto de um
 * pacote (`provides.events` + `provides.eventSchemas`).
 */
function entryFromContractEvent(name, contract) {
  const parsed = parseCanonicalEventName(name);
  if (!parsed) throw new TypeError(`[logos] evento canônico inválido: ${name} (esperado <pacote>:<entidade>.<ação>)`);
  const schema = contract.provides.eventSchemas?.[name];
  const payloadSchema = isRecord(schema?.payloadSchema) ? schema.payloadSchema : {};
  const required = Array.isArray(payloadSchema.required)
    ? payloadSchema.required.filter((field) => typeof field === 'string')
    : [];
  const properties = isRecord(payloadSchema.properties) ? Object.keys(payloadSchema.properties) : [];
  let idempotencyTemplate;
  if (required.includes('executionId')) {
    const entityIdField = required.find((field) => field !== 'executionId' && field.endsWith('Id'));
    if (entityIdField) idempotencyTemplate = `{package}:{data.${entityIdField}}:{action}:{data.executionId}`;
  }
  return {
    name,
    package: contract.package.name,
    entity: parsed.entity,
    action: parsed.action,
    legacy: legacyForCanonicalName(name),
    data: required,
    optionalData: properties.filter((field) => !required.includes(field)),
    description: '',
    ...(idempotencyTemplate ? { idempotencyTemplate } : {}),
  };
}

/**
 * Catálogo de eventos de um perfil (implementação local, mesma semântica do
 * kernel): o conjunto dos eventos declarados pelos pacotes instalados.
 * O catálogo de fallback nasce com os 8 eventos e é selado no import.
 */
class EventCatalogLocal {
  #byName = new Map();
  #sealed = false;

  constructor(initial = []) {
    for (const entry of initial) this.register(entry);
  }

  get sealed() { return this.#sealed; }

  get size() { return this.#byName.size; }

  /** Foto congelada das entradas, na ordem de registro. */
  entries() {
    return Object.freeze([...this.#byName.values()]);
  }

  entryFor(name) {
    return this.#byName.get(name) ?? null;
  }

  has(name) {
    return this.#byName.has(name);
  }

  register(entry) {
    const parsed = parseCanonicalEventName(entry.name);
    if (!parsed) throw new TypeError(`[logos] evento canônico inválido: ${entry.name} (esperado <pacote>:<entidade>.<ação>)`);
    if (parsed.package !== entry.package || parsed.entity !== entry.entity || parsed.action !== entry.action) {
      throw new TypeError(`[logos] evento ${entry.name} não bate com o pacote/entidade/ação declarados`);
    }
    if (entry.package === 'logos') throw new TypeError(`[logos] namespace logos: é reservado ao kernel (o pacote não pode declarar ${entry.name})`);
    if (!Array.isArray(entry.data)) throw new TypeError(`[logos] evento ${entry.name} precisa declarar data como lista de campos`);
    const existing = this.#byName.get(entry.name);
    if (existing) {
      if (sameEntry(existing, entry)) return;
      throw new TypeError(`[logos] evento ${entry.name} já registrado pelo pacote ${existing.package} com outra definição`);
    }
    if (this.#sealed) {
      throw new TypeError(`[logos] catálogo de eventos selado: ${entry.name} precisa ser declarado no manifesto antes do boot`);
    }
    this.#byName.set(entry.name, freezeEntry(entry));
  }

  registerContract(contract) {
    for (const name of contract.provides.events ?? []) {
      if (!isCanonicalEventShape(name)) continue;
      const parsed = parseCanonicalEventName(name);
      if (!parsed) continue;
      if (parsed.package === 'logos') {
        throw new TypeError(`[logos] ${contract.package.name} não pode declarar o evento ${name} do namespace logos: (reservado ao kernel)`);
      }
      if (parsed.package !== contract.package.name) {
        throw new TypeError(`[logos] ${contract.package.name} não pode emitir o evento canônico ${name} do pacote ${parsed.package}`);
      }
      this.register(entryFromContractEvent(name, contract));
    }
  }

  unregisterPackage(packageName) {
    if (this.#sealed) throw new TypeError('[logos] catálogo de eventos selado: não é possível remover pacotes');
    for (const [name, entry] of [...this.#byName.entries()]) {
      if (entry.package === packageName) this.#byName.delete(name);
    }
  }

  seal() {
    this.#sealed = true;
  }
}

const FALLBACK_CATALOG = new EventCatalogLocal(FALLBACK_ENTRIES);
FALLBACK_CATALOG.seal();

/* ───────── Builders/validadores locais (mesma semântica do kernel) ───────── */

function newEventId() {
  return `evt_${randomUUID()}`;
}

function newCorrelationId() {
  return `corr_${randomUUID()}`;
}

/** `'tasks:task.completed'` → `'completed'` (último segmento do nome). */
function eventAction(name) {
  return String(name ?? '').split('.').pop() ?? '';
}

/** Fingerprint determinístico de um conteúdo (mesmo formato do Calendar). */
function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 12);
}

/**
 * Formato da especificação: `<pacote>:<entityId>:<ação>:<versão>`, com um
 * fingerprint opcional (`...:1:<hash12>`) para diferenciar updates de
 * reentregas.
 */
function idempotencyKeyFor({ package: pkg, entityId, action, version = EVENT_ENVELOPE_VERSION_LOCAL, fingerprint: fp }) {
  const base = `${pkg}:${entityId}:${action}:${version}`;
  return fp ? `${base}:${fp}` : base;
}

/** Resolve a chave da entrada: o template dela, ou o formato padrão. */
function resolveIdempotencyKey(entry, entityId, data, fingerprintValue) {
  if (entry.idempotencyTemplate) {
    return entry.idempotencyTemplate
      .replaceAll('{package}', entry.package)
      .replaceAll('{entityId}', entityId)
      .replaceAll('{action}', entry.action)
      .replace(/\{data\.([A-Za-z0-9_]+)\}/g, (_match, field) => String(data?.[field] ?? ''));
  }
  return idempotencyKeyFor({ package: entry.package, entityId, action: entry.action, fingerprint: fingerprintValue });
}

function isActorType(value) {
  return typeof value === 'string' && ACTOR_TYPES.has(value);
}

/**
 * Normaliza o ator (mesma regra dos três pacotes): objeto preservado com
 * `type`/`id` preenchidos, string vira `{ type: 'user', id }`,
 * `originFlowId` vira `{ type: 'flow', id: originFlowId }`, e o padrão é
 * `{ type: 'user', id: 'user' }`. Tipo desconhecido cai para `'user'`.
 */
function normalizeActor(actor, originFlowId) {
  if (actor && typeof actor === 'object') {
    const type = actor.type;
    const id = actor.id;
    return { type: isActorType(type) ? type : 'user', id: typeof id === 'string' ? id : (id ?? null) };
  }
  if (typeof actor === 'string' && actor) return { type: 'user', id: actor };
  if (originFlowId) return { type: 'flow', id: originFlowId };
  return { type: 'user', id: 'user' };
}

/** Campos do modelo compartilhado que mudaram (ordem estável). */
function diffChangedFields(before, after) {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  return [...keys].filter((key) => (before ?? {})[key] !== (after ?? {})[key]).sort();
}

function pickFields(snapshot, fields) {
  const out = {};
  for (const field of fields) out[field] = snapshot?.[field] ?? null;
  return out;
}

/** Duck-type do envelope (mesmo critério do Calendar): distingue o evento do catálogo de um payload legado. */
function isCanonicalEnvelope(value) {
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

function sameStringSet(left, right) {
  return left.length === right.length && left.every((item) => right.includes(item));
}

function validateChangedFields(data, errors) {
  const changed = data.changedFields;
  if (!Array.isArray(changed) || changed.length === 0 || changed.some((field) => typeof field !== 'string' || !field)) {
    errors.push('data.changedFields é obrigatório em *.updated e precisa listar ao menos um campo');
    return;
  }
  for (const side of ['previous', 'current']) {
    const snapshot = data[side];
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      errors.push(`data.${side} é obrigatório em *.updated e precisa ser um objeto`);
      continue;
    }
    if (!sameStringSet(Object.keys(snapshot), changed)) {
      errors.push(`data.${side} precisa conter exatamente os campos de data.changedFields (restrito ao que mudou)`);
    }
  }
}

/**
 * Validação estrutural do envelope + catálogo. Não exige que o envelope
 * tenha `changedFields` no topo, mas quando presente ele precisa espelhar
 * `data.changedFields`. Um nome fora do catálogo é evento desconhecido.
 */
function validateCanonicalEventLocal(value, catalog = FALLBACK_CATALOG) {
  const errors = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, errors: ['envelope precisa ser um objeto'] };
  }
  const envelope = value;
  if (typeof envelope.id !== 'string' || !envelope.id.startsWith('evt_')) errors.push('id é obrigatório e precisa começar com evt_');
  if (typeof envelope.name !== 'string' || !envelope.name) {
    errors.push('name é obrigatório');
    return { ok: false, errors };
  }
  const entry = catalog.entryFor(envelope.name);
  if (!entry) {
    errors.push(`name ${envelope.name} não está no catálogo de eventos do perfil (nenhum pacote instalado o declara)`);
    return { ok: false, errors };
  }
  if (envelope.version !== EVENT_ENVELOPE_VERSION_LOCAL) errors.push(`version precisa ser ${EVENT_ENVELOPE_VERSION_LOCAL}`);
  if (typeof envelope.occurredAt !== 'string' || !ISO_WITH_ZONE.test(envelope.occurredAt) || Number.isNaN(Date.parse(envelope.occurredAt))) {
    errors.push('occurredAt precisa ser ISO 8601 com fuso');
  }
  if (!envelope.source || typeof envelope.source !== 'object'
    || typeof envelope.source.package !== 'string' || !envelope.source.package
    || typeof envelope.source.entityId !== 'string' || !envelope.source.entityId) {
    errors.push('source.package e source.entityId são obrigatórios');
  } else if (envelope.source.package !== entry.package) {
    errors.push(`source.package precisa ser ${entry.package} para o evento ${envelope.name}`);
  }
  if (!envelope.actor || typeof envelope.actor !== 'object' || !isActorType(envelope.actor.type)) {
    errors.push('actor.type precisa ser user, flow, system ou agent');
  } else if (envelope.actor.id !== null && typeof envelope.actor.id !== 'string') {
    errors.push('actor.id precisa ser string ou null');
  }
  if (typeof envelope.correlationId !== 'string' || !envelope.correlationId.startsWith('corr_')) {
    errors.push('correlationId é obrigatório e precisa começar com corr_');
  }
  if (!envelope.data || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) {
    errors.push('data precisa ser um objeto');
    return { ok: false, errors };
  }
  for (const field of entry.data) {
    if (!Object.prototype.hasOwnProperty.call(envelope.data, field)) errors.push(`data.${field} é obrigatório para ${envelope.name}`);
  }
  if (typeof envelope.idempotencyKey !== 'string' || !envelope.idempotencyKey) {
    errors.push('idempotencyKey é obrigatório');
  } else if (entry.idempotencyTemplate) {
    const expected = resolveIdempotencyKey(entry, envelope.source?.entityId ?? '', envelope.data);
    if (envelope.idempotencyKey !== expected) errors.push(`idempotencyKey de ${envelope.name} precisa ser ${expected}`);
  } else if (envelope.source && typeof envelope.source.entityId === 'string') {
    const expected = idempotencyKeyFor({ package: entry.package, entityId: envelope.source.entityId, action: entry.action });
    if (envelope.idempotencyKey !== expected && !envelope.idempotencyKey.startsWith(`${expected}:`)) {
      errors.push(`idempotencyKey precisa ser ${expected} (ou ${expected}:<fingerprint> em *.updated)`);
    }
  }
  const isUpdated = envelope.name.endsWith('.updated');
  if (isUpdated) {
    validateChangedFields(envelope.data, errors);
    if (envelope.changedFields !== undefined) {
      if (!Array.isArray(envelope.changedFields) || !sameStringSet(envelope.changedFields, envelope.data.changedFields ?? [])) {
        errors.push('changedFields (topo) precisa espelhar data.changedFields');
      }
    }
  } else if (envelope.changedFields !== undefined) {
    errors.push('changedFields só existe em *.updated');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Monta o envelope canônico. O nome precisa estar no catálogo (do kernel
 * ou do fallback); `*.updated` exige `changedFields` não vazio (derivado
 * de `before`/`after` ou informado em `data`).
 */
function buildCanonicalEventLocal(input, catalog = FALLBACK_CATALOG) {
  const entry = catalog.entryFor(input.name);
  if (!entry) throw new TypeError(`[logos] evento canônico desconhecido: ${input.name} (nenhum pacote instalado o declara — verifique provides.events do manifesto)`);
  if (!input.entityId || typeof input.entityId !== 'string') throw new TypeError('[logos] entityId é obrigatório');
  if (!input.data || typeof input.data !== 'object' || Array.isArray(input.data)) throw new TypeError('[logos] data precisa ser um objeto');
  const data = { ...input.data };
  const isUpdated = input.name.endsWith('.updated');
  if (input.before !== undefined || input.after !== undefined) {
    if (!isUpdated) throw new TypeError('[logos] before/after só fazem sentido em *.updated');
    const changed = diffChangedFields(input.before, input.after);
    if (changed.length === 0) {
      throw new TypeError(`[logos] ${input.name} sem mudança no modelo compartilhado não é emitido`);
    }
    data.changedFields = changed;
    data.previous = pickFields(input.before, changed);
    data.current = pickFields(input.after, changed);
  }
  for (const field of entry.data) {
    if (!Object.prototype.hasOwnProperty.call(data, field)) {
      throw new TypeError(`[logos] data.${field} é obrigatório para ${input.name}`);
    }
  }
  if (isUpdated) {
    if (!Array.isArray(data.changedFields) || data.changedFields.length === 0) {
      throw new TypeError(`[logos] ${input.name} exige changedFields não vazio`);
    }
  }
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  if (!ISO_WITH_ZONE.test(occurredAt) || Number.isNaN(Date.parse(occurredAt))) {
    throw new TypeError('[logos] occurredAt precisa ser ISO 8601 com fuso');
  }
  const originFlowId = input.originFlowId ?? (typeof data.originFlowId === 'string' ? data.originFlowId : null);
  const envelope = {
    id: newEventId(),
    name: input.name,
    version: EVENT_ENVELOPE_VERSION_LOCAL,
    occurredAt,
    source: { package: entry.package, entityId: input.entityId },
    actor: normalizeActor(input.actor, originFlowId),
    correlationId: input.correlationId ?? newCorrelationId(),
    idempotencyKey: input.idempotencyKey ?? resolveIdempotencyKey(entry, input.entityId, data, input.fingerprint),
    data,
  };
  if (isUpdated) envelope.changedFields = [...data.changedFields];
  return envelope;
}

/**
 * `flows:execution.failed` no formato exato do Flows: a chave carrega o
 * `executionId` e a `correlationId` padrão é `corr_<executionId>`.
 */
function buildExecutionFailedEventLocal({ flowId, executionId, error, correlationId, occurredAt, actor }, catalog = FALLBACK_CATALOG) {
  const corr = correlationId ?? `corr_${executionId || 'unknown'}`;
  return buildCanonicalEventLocal({
    name: 'flows:execution.failed',
    entityId: String(flowId || ''),
    data: { flowId: String(flowId || ''), executionId: String(executionId || ''), error: String(error || 'erro desconhecido'), correlationId: corr },
    correlationId: corr,
    occurredAt,
    actor: actor ?? { type: 'flow', id: String(flowId || '') },
    idempotencyKey: `flows:${flowId || ''}:failed:${executionId || ''}`,
  }, catalog);
}

/**
 * Anti-loop: um evento emitido por um flow nunca volta para o mesmo flow.
 */
function shouldDeliverToFlow(envelope, flowId) {
  if (!flowId || !envelope || typeof envelope !== 'object') return true;
  const actor = envelope.actor;
  if (actor && actor.type === 'flow' && actor.id === flowId) return false;
  const data = envelope.data;
  if (data && typeof data === 'object' && data.originFlowId === flowId) return false;
  return true;
}

/**
 * Filtro por `changedFields` (mesma regra do Flows).
 */
function matchesChangedFields(envelope, wanted) {
  if (!wanted || wanted.length === 0) return true;
  if (!isCanonicalEnvelope(envelope)) return true;
  if (typeof envelope.name === 'string' && envelope.name.endsWith('.updated')) {
    const changed = envelope.data?.changedFields;
    if (!Array.isArray(changed)) return true;
    return changed.some((field) => wanted.includes(field));
  }
  return true;
}

/**
 * Dedupe por `idempotencyKey` para o lado consumidor. Limitado (FIFO).
 */
class EventDedupeLocal {
  #seenKeys = new Map();

  constructor(maxEntries = 10_000) {
    this.maxEntries = maxEntries;
  }

  has(key) {
    return this.#seenKeys.has(key);
  }

  /** Registra a chave; retorna `false` quando ela já tinha sido vista. */
  mark(key) {
    if (this.#seenKeys.has(key)) return false;
    this.#seenKeys.set(key, true);
    while (this.#seenKeys.size > this.maxEntries) {
      const oldest = this.#seenKeys.keys().next().value;
      if (oldest === undefined) break;
      this.#seenKeys.delete(oldest);
    }
    return true;
  }

  get size() {
    return this.#seenKeys.size;
  }

  clear() {
    this.#seenKeys.clear();
  }
}

/**
 * Valida o manifesto de um pacote contra o catálogo.
 */
function validateManifestEventsLocal(contract, catalog = FALLBACK_CATALOG) {
  const errors = [];
  const pkg = contract.package.name;
  for (const name of contract.provides.events ?? []) {
    if (!isCanonicalEventShape(name)) continue;
    const parsed = parseCanonicalEventName(name);
    if (!parsed) continue;
    if (parsed.package === 'logos') {
      errors.push(`provides.events não pode declarar o evento canônico ${name} do namespace logos: (reservado ao kernel)`);
    } else if (parsed.package !== pkg) {
      errors.push(`provides.events não pode emitir o evento canônico ${name} do pacote ${parsed.package}`);
    }
  }
  const checkSubscription = (list, label) => {
    for (const name of list ?? []) {
      if (!isCanonicalEventShape(name)) continue;
      if (!catalog.entryFor(name)) {
        errors.push(`${label} assina o evento canônico desconhecido ${name} (nenhum pacote instalado o emite)`);
      }
    }
  };
  for (const operation of ['publish', 'subscribe', 'transform', 'veto', 'request']) {
    checkSubscription(contract.permissions.events[operation], `permissions.events.${operation}`);
  }
  return { ok: errors.length === 0, errors };
}

/* ───────── Delegação para o kernel quando ele tem o envelope ─────────
 * Cada export abaixo é o do kernel quando disponível, e o local quando
 * não — um kernel parcial (só parte dos exports) usa o local só nos
 * pontos que faltam. As funções do kernel são independentes de `this`,
 * então a referência pode ser usada desligada do namespace. */

const kernelFn = (name) => {
  if (!HAS_KERNEL_ENVELOPE) return null;
  const fn = logosExport(name);
  return typeof fn === 'function' ? fn : null;
};

export const EVENT_ENVELOPE_VERSION = logosExport('EVENT_ENVELOPE_VERSION') ?? EVENT_ENVELOPE_VERSION_LOCAL;

export const LEGACY_EVENT_NAMES = logosExport('LEGACY_EVENT_NAMES') ?? LEGACY_EVENT_NAMES_LOCAL;

export const EventCatalog = (HAS_KERNEL_ENVELOPE && typeof logosExport('EventCatalog') === 'function')
  ? logosExport('EventCatalog')
  : EventCatalogLocal;

export const EventDedupe = (HAS_KERNEL_ENVELOPE && typeof logosExport('EventDedupe') === 'function')
  ? logosExport('EventDedupe')
  : EventDedupeLocal;

/* Catálogo ativo: o do kernel quando ele tem o envelope, o fallback local
 * quando não. O fallback é um singleton selado com os 8 eventos. */
export const getEventCatalog = kernelFn('getEventCatalog')
  ?? (() => FALLBACK_CATALOG);

export const buildCanonicalEvent = kernelFn('buildCanonicalEvent')
  ?? ((input, catalog = FALLBACK_CATALOG) => buildCanonicalEventLocal(input, catalog));

export const validateCanonicalEvent = kernelFn('validateCanonicalEvent')
  ?? ((value, catalog = FALLBACK_CATALOG) => validateCanonicalEventLocal(value, catalog));

export const catalogEntryFor = kernelFn('catalogEntryFor')
  ?? ((name, catalog = FALLBACK_CATALOG) => catalog.entryFor(name));

export const isCanonicalEventName = kernelFn('isCanonicalEventName')
  ?? ((name, catalog = FALLBACK_CATALOG) => typeof name === 'string' && catalog.entryFor(name) !== null);

export const legacyNameForCanonical = kernelFn('legacyNameForCanonical')
  ?? ((name, catalog = FALLBACK_CATALOG) => catalog.entryFor(name)?.legacy ?? legacyForCanonicalName(name));

export const buildExecutionFailedEvent = kernelFn('buildExecutionFailedEvent')
  ?? ((input, catalog = FALLBACK_CATALOG) => buildExecutionFailedEventLocal(input, catalog));

export const validateManifestEvents = kernelFn('validateManifestEvents')
  ?? ((contract, catalog = FALLBACK_CATALOG) => validateManifestEventsLocal(contract, catalog));

/* Puros, sem dependência de catálogo: a implementação local é idêntica à
 * do kernel, então é usada sempre (menos um ponto de divergência). */
export {
  canonicalNameForLegacy,
  diffChangedFields,
  eventAction,
  fingerprint,
  idempotencyKeyFor,
  isCanonicalEnvelope,
  isCanonicalEventShape,
  isLegacyEventName,
  matchesChangedFields,
  newCorrelationId,
  newEventId,
  normalizeActor,
  shouldDeliverToFlow,
};

/* Nomes do catálogo que pertencem a este pacote, derivados do catálogo
 * ativo no boot (ordem de registro — a ordem não é parte do contrato). Um
 * nome fora do catálogo não aparece aqui — e buildCanonicalEvent recusa
 * emiti-lo. Como o kernel monta o catálogo no boot e pode trocá-lo por
 * ativação tardia, os mapas são VISÕES VIVAS de getEventCatalog().entries()
 * (mesmo padrão do adaptador do Flows): cada leitura deriva de novo, sem
 * instantâneo do import. Um perfil sem Calendar não tem `calendar:event.*`
 * aqui (nem no kernel). No fallback, o catálogo local traz os 3 eventos
 * do Calendar (e os 5 de Tasks/Flows, que este pacote não emite). */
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
