import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hasStopLanguage, isHelp, isOwnOptIn, isQuotedReactionAlone, isRelease } from '../src/lexicon.ts'
import { logProjection, renderDriverAssignment, renderRiderAssignment } from '../src/templates.ts'

test('STOP inside a longer message opts out and a quoted reaction alone does not [what_bug_this_catches: quote reactions revoke consent or buried STOP stays a ride command]', () => {
  // BL-044.A2 and its source annotations supply this oracle, not STOP_TOKENS.
  // ES/pt-BR defaults remain pending native review; this tests classification only.
  const requiredStopWords = [
    'STOP', 'STOPALL', 'UNSUBSCRIBE', 'END', 'QUIT', 'CANCEL', 'REVOKE', 'OPTOUT',
    'ALTO', 'PARAR', 'PARE', 'SAIR', 'CANCELAR', 'SALIR', 'BAJA', 'BASTA',
  ]
  for (const word of requiredStopWords) {
    assert.equal(hasStopLanguage(word), true, word)
    assert.equal(hasStopLanguage(`ride reply ${word.toLowerCase()} thanks`), true, word)
  }
  assert.equal(hasStopLanguage('I can come STOP thanks'), true)
  assert.equal(hasStopLanguage('por favor PARAR'), true)
  assert.equal(hasStopLanguage('BASTA'), true)
  assert.equal(isQuotedReactionAlone('"STOP"'), true)
  assert.equal(hasStopLanguage('"STOP"'), false)
  assert.equal(hasStopLanguage('Loved "STOP"'), false)
  assert.equal(hasStopLanguage('Loved "STOP" but STOP'), true)
  assert.equal(hasStopLanguage('STOP before Loved "STOP"'), true)
  assert.equal(isQuotedReactionAlone('Loved "STOP" but STOP'), false)
})

test('only the person own START or UNSTOP is opt-in and HELP changes nothing by itself [what_bug_this_catches: YES or HELP lifts a carrier block]', () => {
  assert.equal(isOwnOptIn('START'), true)
  assert.equal(isOwnOptIn('UNSTOP'), true)
  assert.equal(isOwnOptIn('YES'), false)
  assert.equal(isOwnOptIn('START YES'), false)
  assert.equal(isHelp('HELP'), true)
  assert.equal(isHelp('INFO'), true)
  assert.equal(isHelp('HELP YES'), false)
  assert.equal(isHelp('STOP HELP'), false)
  assert.equal(hasStopLanguage('STOP HELP'), true)
  assert.equal(hasStopLanguage('START'), false)
  assert.equal(hasStopLanguage('UNSTOP'), false)
  // No consent ledger or transport is present in this pure classification suite.
})

test('release words follow the account locale and lose to stop language [what_bug_this_catches: PULAR or LIBERAR handled before STOP, or English RELEASE accepted for pt-BR only]', () => {
  assert.equal(isRelease('RELEASE', 'en'), true)
  assert.equal(isRelease('RELEASE', 'es'), false)
  assert.equal(isRelease('LIBERAR', 'es'), true)
  assert.equal(isRelease('PULAR', 'pt-BR'), true)
  assert.equal(isRelease('LIBERAR', 'pt-BR'), true)
  assert.equal(isRelease('PULAR', 'es'), false)
  assert.equal(isRelease('STOP LIBERAR', 'es'), false)
  assert.equal(isRelease('CANCELAR', 'es'), false)
  // Contract03 locale words and BL-044.A2/A3 require STOP precedence for each.
  const releases = [
    { locale: 'en' as const, word: 'RELEASE' },
    { locale: 'es' as const, word: 'LIBERAR' },
    { locale: 'pt-BR' as const, word: 'PULAR' },
    { locale: 'pt-BR' as const, word: 'LIBERAR' },
  ]
  const stopWords = [
    'STOP', 'STOPALL', 'UNSUBSCRIBE', 'END', 'QUIT', 'CANCEL', 'REVOKE', 'OPTOUT',
    'ALTO', 'PARAR', 'PARE', 'SAIR', 'CANCELAR', 'SALIR', 'BAJA', 'BASTA',
  ]
  for (const { locale, word } of releases) {
    assert.equal(isRelease(word, locale), true)
    for (const stop of stopWords) {
      const reply = `ride ${word} please ${stop}`
      assert.equal(hasStopLanguage(reply), true)
      assert.equal(isRelease(reply, locale), false)
    }
  }
})

test('assignment templates reject secrets and the log projection omits the body [what_bug_this_catches: address or message body written into SMS or logs]', () => {
  const driver = renderDriverAssignment({
    locale: 'en',
    firstNames: ['Ana'],
    stops: [{ label: 'Ana', time: '08:40' }],
    signInUrl: 'https://example.test/sign-in',
  })
  assert.equal(driver.text.includes('08:40'), true)
  assert.equal(driver.text.includes('https://example.test/sign-in'), true)
  assert.equal('body' in logProjection(driver), false)
  assert.equal(driver.nativeReview, 'pending')
  assert.throws(() => renderRiderAssignment({
    locale: 'es',
    driverFirstName: 'Owen',
    vehicle: 'blue van',
    readyWindow: '08:40-08:50',
    leg: 'ida',
    phone: '+15555550123',
  }))
  const rider = renderRiderAssignment({
    locale: 'pt-BR',
    driverFirstName: 'Owen',
    vehicle: 'van azul',
    readyWindow: '08:40-08:50',
    leg: 'ida',
  })
  assert.equal(rider.segmentCount >= 1, true)
  assert.equal(rider.text.includes('+1'), false)
  // Contract03 excludes each named secret field from both assignment shapes.
  // This does not claim sanitization of arbitrary prose or actual SMS delivery.
  for (const locale of ['en', 'es', 'pt-BR'] as const) {
    const driverInput = {
      locale, firstNames: ['Ana', 'Bo'],
      stops: [{ label: 'Ana', time: '08:40' }, { label: 'Bo', time: '08:50' }],
      signInUrl: 'https://example.test/sign-in',
    }
    const riderInput = {
      locale, driverFirstName: 'Owen', vehicle: 'blue van',
      readyWindow: '08:40-08:50', leg: 'outbound',
    }
    const beforeDriver = structuredClone(driverInput), beforeRider = structuredClone(riderInput)
    const renderedDriver = renderDriverAssignment(driverInput)
    const renderedRider = renderRiderAssignment(riderInput)
    assert.deepEqual(driverInput, beforeDriver)
    assert.deepEqual(riderInput, beforeRider)
    assert.ok(renderedDriver.text.includes('Ana 08:40'))
    assert.ok(renderedDriver.text.includes('Bo 08:50'))
    assert.ok(renderedDriver.text.indexOf('Ana 08:40') < renderedDriver.text.indexOf('Bo 08:50'))
    assert.ok(renderedDriver.text.includes(driverInput.signInUrl))
    for (const part of ['Owen', 'blue van', '08:40-08:50', 'outbound'])
      assert.ok(renderedRider.text.includes(part))
    for (const rendered of [renderedDriver, renderedRider]) {
      const before = structuredClone(rendered)
      const log = logProjection(rendered)
      assert.deepEqual(log, {
        templateId: rendered.templateId, locale, segmentCount: rendered.segmentCount,
        nativeReview: 'pending',
      })
      assert.deepEqual(Object.keys(log).sort(), ['locale', 'nativeReview', 'segmentCount', 'templateId'])
      assert.equal('body' in log, false)
      assert.equal('text' in log, false)
      assert.equal(rendered.nativeReview, 'pending')
      assert.ok(Number.isInteger(rendered.segmentCount) && rendered.segmentCount >= 1)
      assert.deepEqual(rendered, before)
    }
    for (const field of ['address', 'phone', 'entryCode'] as const) {
      const secret = { [field]: 'synthetic-private-value' }
      const badDriver = { ...driverInput, ...secret }, badRider = { ...riderInput, ...secret }
      const beforeBadDriver = structuredClone(badDriver), beforeBadRider = structuredClone(badRider)
      assert.throws(() => renderDriverAssignment(badDriver), /cannot include/)
      assert.throws(() => renderRiderAssignment(badRider), /cannot include/)
      assert.deepEqual(badDriver, beforeBadDriver)
      assert.deepEqual(badRider, beforeBadRider)
    }
  }
})
