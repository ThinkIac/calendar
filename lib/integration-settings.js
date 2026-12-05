// packages/calendar/lib/integration-settings.js
//
// Settings da integração Tasks + Calendar + Flows (Fase 1, especificação
// seção 7). O envelope do contrato migrou para o kernel na Fase 3
// (lib/kernel-events.js); estas settings não mudam. Hoje não existe no
// runtime um mecanismo de settings por pacote com UI/storage — por isso os valores vivem como defaults neste módulo,
// com override por variável de ambiente. Os templates de Flows da Fase 2
// carregam a sua própria configuração (ex.: duração do bloqueio por Flow);
// estes valores são os defaults do pacote.
//
//   CALENDAR_ALLOW_FOCUS_BLOCKS=true|false   (default: true)
//   CALENDAR_FOCUS_BLOCK_TITLE_PREFIX="Foco: " (default: "Foco: ")
//   CALENDAR_FOCUS_BLOCK_DURATION_MINUTES=60  (default: 60)

export const DEFAULT_INTEGRATION_SETTINGS = Object.freeze({
  allowFocusBlocks: true,
  focusBlockTitlePrefix: 'Foco: ',
  focusBlockDurationMinutes: 60,
});

const MIN_FOCUS_MINUTES = 5;
const MAX_FOCUS_MINUTES = 480;

function envBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (['false', '0', 'no', 'off'].includes(raw.toLowerCase())) return false;
  if (['true', '1', 'yes', 'on'].includes(raw.toLowerCase())) return true;
  return fallback;
}

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, MIN_FOCUS_MINUTES), MAX_FOCUS_MINUTES);
}

export function resolveIntegrationSettings(overrides = {}) {
  const duration = overrides.focusBlockDurationMinutes
    ?? envInt('CALENDAR_FOCUS_BLOCK_DURATION_MINUTES', DEFAULT_INTEGRATION_SETTINGS.focusBlockDurationMinutes);
  return {
    allowFocusBlocks: overrides.allowFocusBlocks
      ?? envBool('CALENDAR_ALLOW_FOCUS_BLOCKS', DEFAULT_INTEGRATION_SETTINGS.allowFocusBlocks),
    focusBlockTitlePrefix: overrides.focusBlockTitlePrefix
      ?? process.env.CALENDAR_FOCUS_BLOCK_TITLE_PREFIX
      ?? DEFAULT_INTEGRATION_SETTINGS.focusBlockTitlePrefix,
    focusBlockDurationMinutes: Number.isFinite(duration)
      ? Math.min(Math.max(Math.trunc(duration), MIN_FOCUS_MINUTES), MAX_FOCUS_MINUTES)
      : DEFAULT_INTEGRATION_SETTINGS.focusBlockDurationMinutes,
  };
}
