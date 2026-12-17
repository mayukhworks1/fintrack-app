import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

vi.mock('../services/api', () => ({ api: { databases: { sync: vi.fn() } } }))
import { api } from '../services/api'
import SheetSyncDialog from '../components/database/SheetSyncDialog'

const LINK = 'https://docs.google.com/spreadsheets/d/1h8HEQni-iAfiYqnxRJT6rpGFakZq4ixnFLruFykavMs/edit?gid=0#gid=0'

describe('update from a sheet', () => {
  beforeEach(() => vi.clearAllMocks())

  it('sends the Google Sheet link and reports the result', async () => {
    api.databases.sync.mockResolvedValue({ tab: 'Tracker', updated: 18, added: 1, removed: 0 })
    const onSynced = vi.fn(), onClose = vi.fn()
    render(<SheetSyncDialog open dbId="db1" source={null} onSynced={onSynced} onClose={onClose} />)
    const go = screen.getByRole('button', { name: 'Update now' })
    expect(go).toBeDisabled()
    fireEvent.change(screen.getByPlaceholderText(/docs.google.com/), { target: { value: LINK } })
    fireEvent.click(go)
    await waitFor(() => expect(api.databases.sync).toHaveBeenCalledWith('db1', { url: LINK, tab: undefined, remove_missing: true }))
    expect(onSynced).toHaveBeenCalledWith(expect.objectContaining({ added: 1 }))
    expect(onClose).toHaveBeenCalled()
  })

  it('prefills the remembered sheet and shows a refusal in words', async () => {
    api.databases.sync.mockRejectedValue(new Error('This Google Sheet is private.'))
    render(<SheetSyncDialog open dbId="db1" source={{ kind: 'google_sheet', sheet_id: '1h8HEQni-iAfiYqnxRJT6rpGFakZq4ixnFLruFykavMs', tab: 'Tracker', remove_missing: false }}
      onSynced={() => {}} onClose={() => {}} />)
    expect(screen.getByDisplayValue('Tracker')).toBeInTheDocument()
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Update now' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('private')
  })
})
