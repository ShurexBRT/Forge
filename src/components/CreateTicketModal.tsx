import { useState } from 'react'
import { X } from 'lucide-react'
import type { CreateTicketInput, Priority, TicketType } from '../types'

interface CreateTicketModalProps {
  onClose: () => void
  onCreate: (input: CreateTicketInput) => void | Promise<void>
}

export function CreateTicketModal({ onClose, onCreate }: CreateTicketModalProps) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [type, setType] = useState<TicketType>('Task')
  const [priority, setPriority] = useState<Priority>('Medium')
  const [submitting, setSubmitting] = useState(false)
  const [criteriaText, setCriteriaText] = useState('')
  const [error, setError] = useState('')
  const criteria = criteriaText.split('\n').map(item => item.trim()).filter(Boolean)
  const valid = Boolean(title.trim() && description.trim() && criteria.length >= 1 && criteria.length <= 30 && criteria.every(item => item.length <= 500))

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <form
        className="create-modal"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={async (event) => {
          event.preventDefault()
          if (!valid || submitting) return
          setSubmitting(true)
          setError('')
          try {
            await onCreate({ title: title.trim(), description: description.trim(), type, priority, criteria })
            onClose()
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not create ticket. Please try again.')
          } finally { setSubmitting(false) }
        }}
      >
        <div className="modal-header"><strong>New ticket</strong><button type="button" onClick={onClose}><X size={17} /></button></div>
        <input className="title-input" autoFocus placeholder="Ticket title" value={title} onChange={(event) => setTitle(event.target.value)} />
        <textarea placeholder="Describe the problem, goal and expected behavior..." value={description} onChange={(event) => setDescription(event.target.value)} />
        <label>Acceptance criteria (one per line)</label>
        <textarea aria-label="Acceptance criteria" placeholder="What must be true before this can be accepted?" value={criteriaText} onChange={(event) => setCriteriaText(event.target.value)} required />
        {error && <p role="alert">{error}</p>}
        <div className="modal-fields">
          <label>Type<select value={type} onChange={(event) => setType(event.target.value as TicketType)}><option>Bug</option><option>Feature</option><option>Task</option></select></label>
          <label>Priority<select value={priority} onChange={(event) => setPriority(event.target.value as Priority)}><option>Urgent</option><option>High</option><option>Medium</option><option>Low</option></select></label>
        </div>
        <div className="modal-footer"><button className="secondary-button" type="button" onClick={onClose}>Cancel</button><button className="primary-button" type="submit" disabled={submitting || !valid}>{submitting ? 'Creating…' : 'Create ticket'}</button></div>
      </form>
    </div>
  )
}
