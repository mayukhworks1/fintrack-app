import { describe, it, expect } from 'vitest'
import { matchOption } from '../pages/invoices/InvoiceDrawer'

describe('matching a read value to the allowed options', () => {
  const opts = ['Advance', 'Milestone 1', 'Milestone 2', 'Final', 'Retainer']
  it('finds the option inside the value', () => {
    expect(matchOption('Advance 50%', opts)).toBe('Advance')
    expect(matchOption('final payment', opts)).toBe('Final')
  })
  it('is exact when it can be', () => {
    expect(matchOption('milestone 2', opts)).toBe('Milestone 2')
  })
  it('gives up rather than guess', () => {
    expect(matchOption('Kickoff', opts)).toBe(null)
    expect(matchOption('', opts)).toBe(null)
  })
})

describe('matching never guesses a different client', () => {
  const clients = ['Birla Open Minds', 'Birla Smartpath', 'Jacarti', 'Web']
  it('keeps clients apart', () => {
    expect(matchOption('BIRLA SMARTPATH PRIVATE LIMITED', clients)).toBe('Birla Smartpath')
    expect(matchOption('Birla Open Minds Education Limited', clients)).toBe('Birla Open Minds')
    expect(matchOption('Birla Estates', clients)).toBe(null)
    expect(matchOption('Website build', clients)).toBe(null)
  })
})
