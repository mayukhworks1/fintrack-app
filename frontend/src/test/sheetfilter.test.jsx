import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import SheetView from '../components/sheet/SheetView'

const CSV = 'Client,Status,Amount\nBirla,Paid,100\nJacarti,Pending,200\nBirla,Pending,300\nInnovine,Paid,400\n'

describe('a shared sheet’s filters', () => {
  it('keeps only the rows with the picked values, says how many, and clears', () => {
    render(<SheetView text={CSV} meta={{ header: true }} title="Invoices" theme="public" />)
    expect(screen.getByRole('status')).toHaveTextContent('4')
    fireEvent.click(screen.getByRole('button', { name: /^Filter/ }))
    const pop = screen.getByRole('dialog', { name: 'Filter rows' })
    fireEvent.change(within(pop).getByLabelText('Column to filter'), { target: { value: '1' } })
    fireEvent.click(within(pop).getByRole('checkbox', { name: /Pending/ }))
    expect(screen.getByRole('status')).toHaveTextContent(/^2 of 4/)
    fireEvent.change(within(pop).getByLabelText('Column to filter'), { target: { value: '0' } })
    fireEvent.click(within(pop).getByRole('checkbox', { name: /Birla/ }))
    expect(screen.getByRole('status')).toHaveTextContent(/^1 of 4/)
    fireEvent.click(within(pop).getByRole('button', { name: 'Done' }))
    expect(screen.getByText(/Status:/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(screen.getByRole('status')).not.toHaveTextContent(/of/)
  })
})
