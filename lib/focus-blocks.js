// packages/calendar/lib/focus-blocks.js
//
// Bloqueios de foco a partir de tarefas (Fase 1, especificação seção 5.1).
//
// Gatilho: tasks:task.created / tasks:task.updated (nomes do catálogo) e,
// por compatibilidade, os legados tasks:created / tasks:updated.
// Regra: tarefa com dueAt, prioridade normal ou alta e não concluída ganha
// UM CalendarEvent kind:focus que termina em dueAt (duração default 60 min,
// configurável), título "<prefixo><título>" e sourceTaskId preenchido.
// Se a tarefa já tem calendarEventId — ou se já existe um bloqueio com o
// mesmo sourceTaskId — o bloqueio é ATUALIZADO, nunca duplicado.
// Tarefa concluída/cancelada/deletada: remove o bloqueio futuro; o bloqueio
// já iniciado fica no histórico.
//
// Sem loop: este consumidor só escuta eventos do Tasks e só emite eventos
// do Calendar; nada aqui reage a calendar:* — um bloqueio criado nunca
// volta a disparar este código.
//
// Idempotência: o evento de origem, quando traz idempotencyKey (envelope
// do catálogo), é registrado no IntegrationInbox antes de qualquer efeito
// duplicável; reentrega com a mesma chave é ignorada. Eventos legados não
// trazem chave — nesse caso a idempotência vem do upsert por sourceTaskId
// (o mesmo bloqueio é atualizado, não duplicado).
//
// Este módulo é PURO em relação ao runtime: não toca no bus nem no banco.
// A única importação externa é o predicado do envelope canônico do kernel
// (lib/kernel-events.js, re-export de 'logos') — uma função pura, sem
// efeitos. O `store` (implementado no index.js) é a única ponte para o
// Scriba e para os handlers de CRUD — é o que permite testar toda a lógica
// com um store falso, sem subir o runtime.

import { isCanonicalEnvelope } from './kernel-events.js';

export const FOCUS_KIND = 'focus';
export const FOCUS_ELIGIBLE_PRIORITIES = ['normal', 'high'];

/* Nome do evento -> ação. Inclui os nomes do catálogo e os legados. */
export const TASK_EVENT_ACTIONS = {
  'tasks:task.created': 'created',
  'tasks:task.updated': 'updated',
  'tasks:task.completed': 'completed',
  'tasks:task.deleted': 'deleted',
  'tasks:created': 'created',
  'tasks:updated': 'updated',
  'tasks:completed': 'completed',
  'tasks:deleted': 'deleted',
  'tasks:cancelled': 'cancelled',
  'tasks:reopened': 'reopened',
};

const TERMINAL_STATUSES = new Set(['done', 'archived', 'cancelled', 'completed']);

/* Prioridade do Tasks (low | medium | high | urgent) -> catálogo
 * (low | normal | high). `urgent` conta como `high`: se merece urgência,
 * merece foco. Sem prioridade informada, o default do Tasks é medium. */
export function normalizePriority(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'medium' || v === 'normal') return 'normal';
  if (v === 'urgent') return 'high';
  if (v === 'low' || v === 'high') return v;
  return 'normal';
}

/* Normaliza tanto o envelope do catálogo (data.*) quanto o payload plano
 * legado do Tasks (tarefa serializada, ou `base` de moved/completed).
 * Devolve null quando o payload não descreve uma tarefa reconhecível. */
export function normalizeTaskEvent(payload, eventName) {
  const action = TASK_EVENT_ACTIONS[eventName];
  if (!action || !payload || typeof payload !== 'object') return null;

  const enveloped = isCanonicalEnvelope(payload);
  const data = enveloped ? (payload.data ?? {}) : payload;
  const taskId = data.taskId ?? data.id ?? null;
  if (!taskId) return null;

  const actor = enveloped ? (payload.actor ?? null) : null;
  const status = String(data.status ?? '').trim().toLowerCase();
  const completed = action === 'completed'
    || action === 'cancelled'
    || TERMINAL_STATUSES.has(status);

  return {
    taskId: String(taskId),
    action,
    eventName,
    title: data.title ?? '',
    status: status || null,
    completed,
    // Catálogo usa dueAt; o Tasks legado persiste dueDate.
    dueAt: data.dueAt ?? data.dueDate ?? null,
    priority: normalizePriority(data.priority),
    assigneeId: data.assigneeId ?? data.ownerId ?? null,
    projectId: data.projectId ?? data.boardId ?? null,
    calendarEventId: data.calendarEventId ?? null,
    originFlowId: data.originFlowId
      ?? (actor?.type === 'flow' ? actor.id : null)
      ?? null,
    correlationId: enveloped ? (payload.correlationId ?? null) : null,
    idempotencyKey: enveloped ? (payload.idempotencyKey ?? null) : null,
    actor,
  };
}

/* Elegibilidade do bloqueio. Prazo no passado não gera bloqueio: um foco
 * que termina ontem não serve para nada e só poluiria a agenda. */
export function shouldCreateFocusBlock(task, settings, now = new Date()) {
  if (!settings?.allowFocusBlocks) return false;
  if (!task || task.completed) return false;
  if (!FOCUS_ELIGIBLE_PRIORITIES.includes(task.priority)) return false;
  if (!task.dueAt) return false;
  const due = Date.parse(task.dueAt);
  if (Number.isNaN(due)) return false;
  return due > now.getTime();
}

/* Janela do bloqueio: termina exatamente no prazo, com a duração configurada. */
export function computeFocusWindow(dueAt, durationMinutes) {
  const end = new Date(dueAt);
  const start = new Date(end.getTime() - durationMinutes * 60000);
  return { startsAt: start.toISOString(), endsAt: end.toISOString() };
}

export function focusBlockTitle(title, prefix) {
  return `${prefix}${String(title ?? '').trim()}`;
}

/* Remove o bloqueio futuro da tarefa; o já iniciado é mantido no histórico.
 * `existing` evita uma segunda leitura quando o chamador já o tem.
 *
 * ATENÇÃO — soft delete: o Scriba acrescenta `deletedAt` a todas as
 * tabelas, então `store.delete()` NÃO apaga a linha — preenche `deletedAt`
 * e a linha continua na tabela crua. O que some é a VISIBILIDADE: `query()`
 * filtra `deletedAt IS NULL`, então o bloqueio some de `findBySourceTaskId`
 * e de todas as listagens. Uma verificação por SQL cru sem esse filtro vê
 * a linha e conclui — errado — que nada foi removido (foi o falso alarme
 * de 2026-12-06: após `deleteTask`, os bloqueios estavam com `deletedAt`
 * preenchido e `COUNT(*) WHERE deletedAt IS NULL` era 0). Verificar a
 * remoção sempre pela listagem (ou por `deletedAt IS NULL`), nunca pela
 * presença da linha na tabela. */
export async function removeFutureFocusBlock(store, taskId, existing = null, ctx = {}) {
  const block = existing ?? await store.findBySourceTaskId(taskId);
  if (!block) return { outcome: 'noop', reason: 'no-focus-block' };
  const start = Date.parse(block.startAt ?? block.startsAt ?? '');
  if (Number.isFinite(start) && start > Date.now()) {
    await store.delete(block.id, ctx);
    return { outcome: 'removed', eventId: block.id };
  }
  return { outcome: 'kept-started', eventId: block.id, reason: 'already-started' };
}

/* Cria ou atualiza o bloqueio de foco da tarefa. Devolve o desfecho e,
 * quando houver, o id do evento. */
export async function syncFocusBlock(store, settings, task) {
  const existing = (await store.findBySourceTaskId(task.taskId))
    ?? (task.calendarEventId ? await store.findById(task.calendarEventId) : null);

  if (!shouldCreateFocusBlock(task, settings)) {
    // Inelegível agora (sem prazo, prioridade baixa, concluída, prazo
    // passado): remove bloqueio futuro órfão, se houver.
    if (existing) return removeFutureFocusBlock(store, task.taskId, existing, focusCtx(task));
    return { outcome: 'noop', reason: 'not-eligible' };
  }

  const { startsAt, endsAt } = computeFocusWindow(task.dueAt, settings.focusBlockDurationMinutes);
  const data = {
    title: focusBlockTitle(task.title, settings.focusBlockTitlePrefix),
    startAt: startsAt,
    endAt: endsAt,
    allDay: false,
    kind: FOCUS_KIND,
    sourceTaskId: task.taskId,
    originFlowId: task.originFlowId ?? null,
    source: 'tasks',
  };
  const ctx = focusCtx(task);
  if (existing) {
    const updated = await store.update(existing.id, data, ctx);
    return { outcome: 'updated', eventId: updated?.id ?? existing.id };
  }
  const created = await store.create(data, ctx);
  return { outcome: 'created', eventId: created?.id ?? null };
}

function focusCtx(task) {
  return {
    correlationId: task.correlationId,
    actor: task.actor,
    originFlowId: task.originFlowId,
  };
}

/* Ponto de entrada do consumidor. `store` é a ponte para o Scriba/CRUD:
 *
 *   findBySourceTaskId(taskId) -> evento serializado | null
 *   findById(id)               -> evento serializado | null
 *   create(data, ctx)          -> evento criado
 *   update(id, changes, ctx)   -> evento atualizado
 *   delete(id, ctx)            -> void
 *   isTaskCompleted(taskId)    -> boolean (legado: sem status no payload)
 *   seen(idempotencyKey)       -> boolean
 *   remember(idempotencyKey, meta) -> void
 *
 * A chave só é gravada DEPOIS do efeito concluir: se o processamento
 * falhar, a próxima entrega tenta de novo. */
export async function handleTaskEvent(store, settings, task) {
  if (task.idempotencyKey && await store.seen(task.idempotencyKey)) {
    return { outcome: 'skipped', reason: 'duplicate-idempotency-key' };
  }

  let result;
  if (task.action === 'completed' || task.action === 'deleted' || task.action === 'cancelled') {
    result = await removeFutureFocusBlock(store, task.taskId, null, focusCtx(task));
  } else if (task.action === 'reopened') {
    // Saiu de concluído: nada a remover; o próximo updated recria o
    // bloqueio se a tarefa voltar a ser elegível.
    result = { outcome: 'noop', reason: 'reopened' };
  } else {
    // created / updated. O evento legado não carrega status: uma tarefa
    // concluída por movimentação emite tasks:completed ANTES de
    // tasks:updated, e o consumidor marca isso em isTaskCompleted para o
    // updated não recriar o bloqueio que o completed acabou de remover.
    const effective = (typeof store.isTaskCompleted === 'function' && store.isTaskCompleted(task.taskId))
      ? { ...task, completed: true }
      : task;
    result = await syncFocusBlock(store, settings, effective);
  }

  if (task.idempotencyKey) {
    await store.remember(task.idempotencyKey, {
      eventName: task.eventName,
      taskId: task.taskId,
      outcome: result.outcome,
      correlationId: task.correlationId,
    });
  }
  return result;
}
