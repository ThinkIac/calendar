// Testes de contrato da integração Tasks + Calendar + Flows — Fase 1.
//
// Cobrem o envelope comum (especificação seção 3), as settings, a
// normalização dos eventos do Tasks (catálogo + legados) e a sincronização
// de bloqueios de foco com deduplicação por idempotencyKey — tudo com
// funções puras e um store falso, sem subir o runtime (os módulos não
// importam 'logos', então `node --test` basta).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  CONTRACT_VERSION,
  CATALOG_EVENTS,
  LEGACY_EVENTS,
  buildEnvelope,
  fingerprint,
  idempotencyKeyFor,
  isIntegrationEnvelope,
} from '../lib/integration-envelope.js';
import {
  DEFAULT_INTEGRATION_SETTINGS,
  resolveIntegrationSettings,
} from '../lib/integration-settings.js';
import {
  normalizeTaskEvent,
  shouldCreateFocusBlock,
  computeFocusWindow,
  focusBlockTitle,
  handleTaskEvent,
} from '../lib/focus-blocks.js';

const root = new URL('..', import.meta.url);

/* ───────── Envelope ───────── */

test('envelope: tem todos os campos do contrato, versão 1', () => {
  const env = buildEnvelope({
    name: CATALOG_EVENTS.created,
    entityId: 'event_123',
    data: { eventId: 'event_123', title: 'Sync' },
  });
  assert.equal(env.version, 1);
  assert.equal(env.version, CONTRACT_VERSION);
  assert.match(env.id, /^evt_/);
  assert.match(env.correlationId, /^corr_/);
  assert.equal(env.name, 'calendar:event.created');
  assert.deepEqual(env.source, { package: 'calendar', entityId: 'event_123' });
  assert.deepEqual(env.actor, { type: 'user', id: 'unknown' });
  assert.equal(env.idempotencyKey, 'calendar:event_123:created:1');
  assert.equal(env.data.title, 'Sync');
  assert.ok(!Number.isNaN(Date.parse(env.occurredAt)), 'occurredAt é ISO-8601');
  assert.equal(isIntegrationEnvelope(env), true);
  assert.equal(isIntegrationEnvelope({ id: 'x', title: 'flat' }), false);
});

test('envelope: propaga actor e correlationId do evento de origem', () => {
  const env = buildEnvelope({
    name: CATALOG_EVENTS.created,
    entityId: 'event_9',
    data: {},
    actor: { type: 'flow', id: 'flow_1' },
    correlationId: 'corr_abc',
  });
  assert.deepEqual(env.actor, { type: 'flow', id: 'flow_1' });
  assert.equal(env.correlationId, 'corr_abc');
});

test('envelope: updated leva fingerprint — reentrega igual, update novo diferente', () => {
  const keyA = idempotencyKeyFor(CATALOG_EVENTS.updated, 'event_1', {
    fingerprint: fingerprint({ changedFields: ['title'], current: { title: 'A' } }),
  });
  const keyA2 = idempotencyKeyFor(CATALOG_EVENTS.updated, 'event_1', {
    fingerprint: fingerprint({ changedFields: ['title'], current: { title: 'A' } }),
  });
  const keyB = idempotencyKeyFor(CATALOG_EVENTS.updated, 'event_1', {
    fingerprint: fingerprint({ changedFields: ['title'], current: { title: 'B' } }),
  });
  assert.equal(keyA, keyA2, 'mesmo conteúdo, mesma chave (reentrega)');
  assert.notEqual(keyA, keyB, 'conteúdo diferente, chave diferente');
  assert.match(keyA, /^calendar:event_1:updated:1:[0-9a-f]{12}$/);
  assert.equal(idempotencyKeyFor(CATALOG_EVENTS.deleted, 'event_1'), 'calendar:event_1:deleted:1');
});

test('envelope: catálogo e legados não se confundem', () => {
  assert.deepEqual(Object.values(CATALOG_EVENTS), [
    'calendar:event.created',
    'calendar:event.updated',
    'calendar:event.deleted',
  ]);
  assert.deepEqual(Object.values(LEGACY_EVENTS), [
    'calendar:created',
    'calendar:updated',
    'calendar:deleted',
  ]);
});

/* ───────── Settings ───────── */

test('settings: defaults da especificação (seção 7)', () => {
  assert.deepEqual({ ...DEFAULT_INTEGRATION_SETTINGS }, {
    allowFocusBlocks: true,
    focusBlockTitlePrefix: 'Foco: ',
    focusBlockDurationMinutes: 60,
  });
  const resolved = resolveIntegrationSettings();
  assert.equal(resolved.allowFocusBlocks, true);
  assert.equal(resolved.focusBlockTitlePrefix, 'Foco: ');
  assert.equal(resolved.focusBlockDurationMinutes, 60);
});

test('settings: override por argumento e por env', () => {
  const prev = process.env.CALENDAR_FOCUS_BLOCK_DURATION_MINUTES;
  process.env.CALENDAR_FOCUS_BLOCK_DURATION_MINUTES = '90';
  try {
    assert.equal(resolveIntegrationSettings().focusBlockDurationMinutes, 90);
    assert.equal(resolveIntegrationSettings({ focusBlockDurationMinutes: 30 }).focusBlockDurationMinutes, 30);
    assert.equal(resolveIntegrationSettings({ allowFocusBlocks: false }).allowFocusBlocks, false);
  } finally {
    if (prev === undefined) delete process.env.CALENDAR_FOCUS_BLOCK_DURATION_MINUTES;
    else process.env.CALENDAR_FOCUS_BLOCK_DURATION_MINUTES = prev;
  }
});

/* ───────── Normalização de eventos do Tasks ───────── */

// Envelope do Tasks MONTADO À MÃO (não com buildEnvelope, que é do pacote
// calendar e geraria chave `calendar:*`): o que importa aqui é o formato
// do catálogo, não o emissor.
let evtSeq = 0;
function catalogTaskEvent(eventName, overrides = {}) {
  const action = eventName.split('.').pop();
  const data = {
    taskId: 'task_1',
    title: 'Escrever relatório',
    status: 'todo',
    dueAt: '2026-12-06T15:00:00-03:00',
    assigneeId: 'u1',
    projectId: 'p1',
    priority: 'medium',
    ...overrides,
  };
  return {
    id: `evt_test_${++evtSeq}`,
    name: eventName,
    version: 1,
    occurredAt: new Date().toISOString(),
    source: { package: 'tasks', entityId: data.taskId },
    actor: { type: 'user', id: 'u1' },
    correlationId: 'corr_1',
    idempotencyKey: `tasks:${data.taskId}:${action}:1`,
    data,
  };
}

test('normalize: envelope do catálogo (dueAt, priority medium -> normal)', () => {
  const task = normalizeTaskEvent(catalogTaskEvent('tasks:task.created'), 'tasks:task.created');
  assert.equal(task.taskId, 'task_1');
  assert.equal(task.action, 'created');
  assert.equal(task.dueAt, '2026-12-06T15:00:00-03:00');
  assert.equal(task.priority, 'normal');
  assert.equal(task.completed, false);
  assert.equal(task.correlationId, 'corr_1');
  assert.equal(task.idempotencyKey, 'tasks:task_1:created:1');
  assert.deepEqual(task.actor, { type: 'user', id: 'u1' });
});

test('normalize: prioridade urgent vira high; done vira completed', () => {
  const urgent = normalizeTaskEvent(
    catalogTaskEvent('tasks:task.created', { priority: 'urgent' }), 'tasks:task.created',
  );
  assert.equal(urgent.priority, 'high');
  const done = normalizeTaskEvent(
    catalogTaskEvent('tasks:task.updated', { status: 'done' }), 'tasks:task.updated',
  );
  assert.equal(done.completed, true);
});

test('normalize: legado tasks:created (payload plano, dueDate)', () => {
  const legacy = {
    id: 'task_2', title: 'Ligar para o cliente', priority: 'high',
    dueDate: '2026-12-06T10:00:00-03:00', boardId: 'b1', columnId: 'c1', tags: [],
  };
  const task = normalizeTaskEvent(legacy, 'tasks:created');
  assert.equal(task.taskId, 'task_2');
  assert.equal(task.dueAt, '2026-12-06T10:00:00-03:00');
  assert.equal(task.priority, 'high');
  assert.equal(task.projectId, 'b1');
  assert.equal(task.idempotencyKey, null, 'legado não traz chave');
});

test('normalize: legado tasks:completed (base de movimentação)', () => {
  const task = normalizeTaskEvent(
    { id: 'task_3', title: 'Feito', boardId: 'b1', toColumnId: 'c-done' },
    'tasks:completed',
  );
  assert.equal(task.completed, true);
  assert.equal(task.action, 'completed');
});

test('normalize: payload sem id ou evento desconhecido -> null', () => {
  assert.equal(normalizeTaskEvent({ title: 'sem id' }, 'tasks:created'), null);
  assert.equal(normalizeTaskEvent(null, 'tasks:created'), null);
  assert.equal(normalizeTaskEvent(catalogTaskEvent('tasks:task.created'), 'tasks:unknown'), null);
});

/* ───────── Elegibilidade e janela do foco ───────── */

test('shouldCreateFocusBlock: matriz de elegibilidade', () => {
  const settings = resolveIntegrationSettings();
  const base = {
    taskId: 't', title: 'X', priority: 'normal',
    dueAt: new Date(Date.now() + 3600_000).toISOString(), completed: false,
  };
  assert.equal(shouldCreateFocusBlock(base, settings), true);
  assert.equal(shouldCreateFocusBlock({ ...base, priority: 'high' }, settings), true);
  assert.equal(shouldCreateFocusBlock({ ...base, priority: 'low' }, settings), false);
  assert.equal(shouldCreateFocusBlock({ ...base, completed: true }, settings), false);
  assert.equal(shouldCreateFocusBlock({ ...base, dueAt: null }, settings), false);
  assert.equal(shouldCreateFocusBlock({ ...base, dueAt: '2020-01-01T00:00:00Z' }, settings), false);
  assert.equal(shouldCreateFocusBlock({ ...base, dueAt: 'não-data' }, settings), false);
  assert.equal(shouldCreateFocusBlock(base, { ...settings, allowFocusBlocks: false }), false);
});

test('computeFocusWindow: termina no prazo, 60 min por default', () => {
  const { startsAt, endsAt } = computeFocusWindow('2026-12-06T15:00:00.000Z', 60);
  assert.equal(endsAt, '2026-12-06T15:00:00.000Z');
  assert.equal(startsAt, '2026-12-06T14:00:00.000Z');
  assert.equal(focusBlockTitle('Escrever relatório', 'Foco: '), 'Foco: Escrever relatório');
});

/* ───────── Sincronização com store falso ───────── */

function fakeStore() {
  const events = new Map();
  const inbox = new Set();
  let seq = 0;
  return {
    events,
    inbox,
    async findBySourceTaskId(taskId) {
      return [...events.values()].find(e => e.sourceTaskId === taskId && e.kind === 'focus') ?? null;
    },
    async findById(id) { return events.get(id) ?? null; },
    async create(data) {
      const ev = { id: `event_${++seq}`, ...data };
      events.set(ev.id, ev);
      return ev;
    },
    async update(id, changes) {
      const ev = { ...events.get(id), ...changes };
      events.set(id, ev);
      return ev;
    },
    async delete(id) { events.delete(id); },
    isTaskCompleted: () => false,
    async seen(key) { return inbox.has(key); },
    async remember(key) { inbox.add(key); },
  };
}

const futureDue = (hours = 2) => new Date(Date.now() + hours * 3600_000).toISOString();

test('sync: created cria exatamente um bloqueio de foco', async () => {
  const store = fakeStore();
  const settings = resolveIntegrationSettings();
  const dueAt = futureDue();
  const task = normalizeTaskEvent(
    catalogTaskEvent('tasks:task.created', { dueAt }), 'tasks:task.created',
  );
  const res = await handleTaskEvent(store, settings, task);
  assert.equal(res.outcome, 'created');
  assert.equal(store.events.size, 1);
  const [block] = store.events.values();
  assert.equal(block.kind, 'focus');
  assert.equal(block.sourceTaskId, 'task_1');
  assert.equal(block.title, 'Foco: Escrever relatório');
  assert.equal(new Date(block.endAt).toISOString(), new Date(dueAt).toISOString());
  assert.equal(
    new Date(block.startAt).toISOString(),
    new Date(Date.parse(dueAt) - 60 * 60000).toISOString(),
  );
  assert.equal(store.inbox.size, 1, 'chave registrada no inbox');
});

test('sync: reentrega com a mesma idempotencyKey não duplica', async () => {
  const store = fakeStore();
  const settings = resolveIntegrationSettings();
  const envelope = catalogTaskEvent('tasks:task.created', { dueAt: futureDue() });
  const first = await handleTaskEvent(store, settings, normalizeTaskEvent(envelope, 'tasks:task.created'));
  const second = await handleTaskEvent(store, settings, normalizeTaskEvent(envelope, 'tasks:task.created'));
  assert.equal(first.outcome, 'created');
  assert.equal(second.outcome, 'skipped');
  assert.equal(second.reason, 'duplicate-idempotency-key');
  assert.equal(store.events.size, 1);
});

test('sync: updated move o MESMO bloqueio (nunca um segundo)', async () => {
  const store = fakeStore();
  const settings = resolveIntegrationSettings();
  const created = normalizeTaskEvent(
    catalogTaskEvent('tasks:task.created', { dueAt: futureDue() }), 'tasks:task.created',
  );
  const r1 = await handleTaskEvent(store, settings, created);
  const newDue = futureDue(5);
  const updated = normalizeTaskEvent(
    catalogTaskEvent('tasks:task.updated', { dueAt: newDue, title: 'Escrever relatório v2' }),
    'tasks:task.updated',
  );
  const r2 = await handleTaskEvent(store, settings, updated);
  assert.equal(r2.outcome, 'updated');
  assert.equal(r2.eventId, r1.eventId);
  assert.equal(store.events.size, 1);
  const [block] = store.events.values();
  assert.equal(block.title, 'Foco: Escrever relatório v2');
  assert.equal(new Date(block.endAt).toISOString(), new Date(newDue).toISOString());
});

test('sync: completed remove bloqueio futuro; iniciado fica no histórico', async () => {
  const store = fakeStore();
  const settings = resolveIntegrationSettings();
  const created = normalizeTaskEvent(
    catalogTaskEvent('tasks:task.created', { dueAt: futureDue() }), 'tasks:task.created',
  );
  await handleTaskEvent(store, settings, created);
  const completed = normalizeTaskEvent(
    { taskId: 'task_1', title: 'Escrever relatório', status: 'done' },
    'tasks:task.completed',
  );
  // Sem envelope, o completed não traz idempotencyKey: processa e remove.
  const res = await handleTaskEvent(store, settings, completed);
  assert.equal(res.outcome, 'removed');
  assert.equal(store.events.size, 0);

  // Bloqueio já iniciado: fica.
  const store2 = fakeStore();
  const started = normalizeTaskEvent(
    catalogTaskEvent('tasks:task.created', { dueAt: futureDue() }), 'tasks:task.created',
  );
  await handleTaskEvent(store2, settings, started);
  const [block] = store2.events.values();
  block.startAt = new Date(Date.now() - 600_000).toISOString(); // começou há 10 min
  const res2 = await handleTaskEvent(store2, settings, completed);
  assert.equal(res2.outcome, 'kept-started');
  assert.equal(store2.events.size, 1);
});

test('sync: tarefa sem prazo, prioridade baixa ou allowFocusBlocks=false não cria nada', async () => {
  const store = fakeStore();
  const settings = resolveIntegrationSettings();
  const noDue = normalizeTaskEvent(
    catalogTaskEvent('tasks:task.created', { taskId: 'task_no_due', dueAt: null }),
    'tasks:task.created',
  );
  assert.deepEqual(await handleTaskEvent(store, settings, noDue), { outcome: 'noop', reason: 'not-eligible' });
  const low = normalizeTaskEvent(
    catalogTaskEvent('tasks:task.created', { taskId: 'task_low', dueAt: futureDue(), priority: 'low' }),
    'tasks:task.created',
  );
  assert.equal((await handleTaskEvent(store, settings, low)).outcome, 'noop');
  const off = normalizeTaskEvent(
    catalogTaskEvent('tasks:task.created', { taskId: 'task_off', dueAt: futureDue() }),
    'tasks:task.created',
  );
  assert.equal((await handleTaskEvent(store, { ...settings, allowFocusBlocks: false }, off)).outcome, 'noop');
  assert.equal(store.events.size, 0);
});

/* ───────── Fiação no index.js / schema ───────── */

test('index.js emite o catálogo, assina tasks:* e expõe kind/sourceTaskId', async () => {
  const index = await readFile(new URL('index.js', root), 'utf8');
  assert.match(index, /catalogName: CATALOG_EVENTS\.created/);
  assert.match(index, /catalogName: CATALOG_EVENTS\.updated/);
  assert.match(index, /catalogName: CATALOG_EVENTS\.deleted/);
  assert.match(index, /legacyName: LEGACY_EVENTS\.created/);
  assert.match(index, /emitIntegrationEvent\(\{/);
  assert.match(index, /on\(eventName,/);
  assert.match(index, /wireTaskSubscriptions\(\)/);
  assert.match(index, /integrationInbox/);
  assert.match(index, /sourceTaskId/);
  assert.match(index, /@param \{string\?\} data\.kind/);
});

test('schema.prisma tem o modelo compartilhado e o inbox', async () => {
  const schema = await readFile(new URL('schema.prisma', root), 'utf8');
  assert.match(schema, /kind\s+String/);
  assert.match(schema, /sourceTaskId\s+String\?/);
  assert.match(schema, /originFlowId\s+String\?/);
  assert.match(schema, /model IntegrationInbox/);
  assert.match(schema, /idempotencyKey\s+String/);
});
