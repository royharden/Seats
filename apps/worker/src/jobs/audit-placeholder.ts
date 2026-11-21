import { logProjection, type RenderedTemplate } from '../../../../packages/i18n/src/templates.ts'

/**
 * STUB. The message audit store belongs to WP-01.
 * This module does not open a database and never stores the message body.
 * A later hardening pass replaces it.
 */
export const PLACEHOLDER_AUDIT = 'placeholder:wp-01-message-audit'

export function placeholderAudit(rendered: RenderedTemplate): {
  interfaceName: typeof PLACEHOLDER_AUDIT
  stored: false
  bodyStored: false
  projection: ReturnType<typeof logProjection>
} {
  return {
    interfaceName: PLACEHOLDER_AUDIT,
    stored: false,
    bodyStored: false,
    projection: logProjection(rendered),
  }
}
