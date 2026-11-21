/** Local sink only. A mock acceptance is never a carrier delivery. */

export const MOCK_DELIVERY_LABEL = 'mock delivery'

export type MockMode = 'accept' | 'definite_reject' | 'timeout_after_possible_accept'

export type MockReceipt = {
  transport: 'mock'
  label: typeof MOCK_DELIVERY_LABEL
  outcome: 'mock_accepted' | 'definite_reject' | 'uncertain'
  bodyLogged: false
}

export function submitMock(mode: MockMode): MockReceipt {
  if (mode === 'definite_reject') {
    return { transport: 'mock', label: MOCK_DELIVERY_LABEL, outcome: 'definite_reject', bodyLogged: false }
  }
  if (mode === 'timeout_after_possible_accept') {
    return { transport: 'mock', label: MOCK_DELIVERY_LABEL, outcome: 'uncertain', bodyLogged: false }
  }
  return { transport: 'mock', label: MOCK_DELIVERY_LABEL, outcome: 'mock_accepted', bodyLogged: false }
}
