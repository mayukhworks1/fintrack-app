import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'

const notes = []
vi.mock('../services/api', () => ({
  API_BASE_URL: '',
  api: {
    pages: {
      publicNotes: vi.fn(async () => ({ enabled: true, notes })),
      publicAddNote: vi.fn(async (slug, body) => ({ id: 'n1', name: body.name, body: body.body, anchor: body.anchor, created_at: '2026-12-19T10:00:00Z', resolved: false })),
    },
  },
}))
import { api } from '../services/api'
import PublicDatabase from '../components/database/PublicDatabase'

const SCHEMA = {
  properties: [
    { id: 'title', name: 'Activity', type: 'title' },
    { id: 'st', name: 'Status', type: 'select', options: [{ id: 'a', name: 'In progress', color: 'blue' }, { id: 'b', name: 'Done', color: 'green' }] },
    { id: 'dep', name: 'Dependency (people)', type: 'multi_select', options: [{ id: 's', name: 'Sakshi', color: 'green' }, { id: 'h', name: 'Hardik', color: 'red' }] },
    { id: 'upd', name: 'Latest update', type: 'text' },
    { id: 'tgt', name: 'Target', type: 'text' },
  ],
  views: [{ id: 'v1', name: 'Table', type: 'table' }],
  default_view: 'v1',
}
const ROWS = [
  { id: 'r1', title: 'Audit agent', position: 1, props: { st: 'a', dep: ['s', 'h'], upd: 'A long update about the audit agent and what happened this week.' } },
  { id: 'r2', title: 'Upload automation', position: 2, props: { st: 'a', dep: ['s'], upd: 'Scoped.' } },
  { id: 'r3', title: 'CRO agent', position: 3, props: { st: 'b', dep: ['h'] } },
]
const page = { id: 'pg', slug: 'trk', title: 'Tracker', content_type: 'database', metadata: { database: SCHEMA }, database_rows: ROWS }

describe('visitors on a shared database', () => {
  beforeEach(() => { localStorage.clear(); vi.clearAllMocks(); notes.length = 0 })

  it('picks a range of cells and leaves a note on exactly those', async () => {
    const { container } = render(<PublicDatabase page={page} />)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Notes/ })).toBeInTheDocument())
    fireEvent.click(container.querySelector('td[data-row="r1"][data-prop="st"]'))
    fireEvent.click(container.querySelector('td[data-row="r2"][data-prop="dep"]'), { shiftKey: true })
    const bar = screen.getByText(/4 cells · 2 rows/).closest('[role=status]')
    fireEvent.click(within(bar).getByRole('button', { name: 'Add a note' }))
    const dialog = screen.getByRole('dialog', { name: 'Add a note' })
    fireEvent.change(within(dialog).getByLabelText('Your name'), { target: { value: 'Sakshi' } })
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Note' }), { target: { value: 'Please update these.' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add note' }))
    await waitFor(() => expect(api.pages.publicAddNote).toHaveBeenCalled())
    const [slug, body] = api.pages.publicAddNote.mock.calls[0]
    expect(slug).toBe('trk')
    expect(body.anchor.rows.sort()).toEqual(['r1', 'r2'])
    expect(body.anchor.props.sort()).toEqual(['dep', 'st'])
    expect(body.name).toBe('Sakshi')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Notes · 1' })).toBeInTheDocument())
    expect(container.querySelector('td[data-row="r1"][data-prop="st"]').className).toContain('fdb-noted')
  })

  it('opens a row in full, hides empty fields, and steps to the next row', async () => {
    render(<PublicDatabase page={page} />)
    fireEvent.click(screen.getByRole('button', { name: 'Audit agent' }))
    const panel = screen.getByRole('dialog', { name: 'Audit agent' })
    expect(within(panel).getByText('Row 1 of 3')).toBeInTheDocument()
    expect(within(panel).getByText(/A long update about the audit agent/)).toBeInTheDocument()
    expect(within(panel).getByText(/1 empty field \(Target\)/)).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: 'Next row' }))
    expect(screen.getByRole('dialog', { name: 'Upload automation' })).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Upload automation' })).toBeNull()
  })

  it('breaks rows down per person and status in the pivot, and filters from a number', async () => {
    render(<PublicDatabase page={page} />)
    fireEvent.click(screen.getByRole('button', { name: 'Insights' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Pivot table' }))
    const table = screen.getByRole('table', { name: 'Dependency (people) by Status' })
    fireEvent.click(within(table).getByRole('button', { name: 'Sakshi, In progress: 2' }))
    expect(screen.getAllByText(/2 of 3 rows/).length).toBeGreaterThan(0)
  })
})
