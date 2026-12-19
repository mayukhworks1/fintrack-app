import { describe, it, expect } from 'vitest'
import { isPeopleProp, splitNames } from '../components/database/DbInsights'

const sel = (name, ...opts) => ({ type: 'select', name, options: opts.map((n, i) => ({ id: `o${i}`, name: n })) })

describe('people columns', () => {
  it('splits names', () => {
    expect(splitNames('Sakshi, Shami')).toEqual(['Sakshi', 'Shami'])
    expect(splitNames('Umika & Sakshi')).toEqual(['Umika', 'Sakshi'])
  })
  it('knows a people column by its name or by lists of names', () => {
    expect(isPeopleProp(sel('Dependency (people)', 'Sakshi'))).toBe(true)
    expect(isPeopleProp(sel('Reviewers', 'Sakshi, Shami', 'Hardik, Sakshi', 'Akash'))).toBe(true)
  })
  it('does not take a status with a phrase for people', () => {
    expect(isPeopleProp(sel('Status', 'In progress', 'Live; case studies in rework', 'Done'))).toBe(false)
    expect(isPeopleProp(sel('Area', 'Shopify AI agents', 'Process'))).toBe(false)
  })
})
