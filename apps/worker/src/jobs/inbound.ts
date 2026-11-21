import { interpretInbound, type InboundContext, type InboundEffect } from '../../../../packages/ai/interpreter/src/interpret.ts'

/** Stop language is an opt-out inside interpretInbound and is not passed to the model. */
export function runInbound(ctx: InboundContext): InboundEffect {
  let called = false
  const guarded: InboundContext = {
    ...ctx,
    model: ctx.model
      ? (body) => {
          called = true
          return ctx.model!(body)
        }
      : null,
  }
  const effect = interpretInbound(guarded)
  if (effect.kind === 'opt_out' && called) {
    throw new Error('stop language reached the model')
  }
  return effect
}
