import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Session } from '@supabase/supabase-js'
import { INVALID_SESSION_MESSAGE } from '@/lib/auth'
import { queryClient } from '@/lib/query-client'
import { isClaudeAccountKey } from '@/shared/codex'

import { endDateFromNote, planEndFromDateInput, planEndToDateInput } from './plan-end'
import { normalizeNoteEmail, noteKey, type NoteProvider } from './account-note-identity'

/**
 * Owner-only passwords and notes, shown inline in the Plans table. The values
 * are encrypted at rest, decrypted only for the owner's session, and never
 * sent to invited viewers (the API refuses anyone but the owner).
 */
export interface AccountNote {
  chatgptPassword: string | null
  email: string
  provider: NoteProvider
  googlePassword: string | null
  note: string | null
  updatedAt: string | null
}

export interface NoteDraft {
  chatgptPassword: string
  email: string
  provider: NoteProvider
  googlePassword: string
  note: string
}

export type SecretField = 'chatgptPassword' | 'googlePassword'

export const MASK = '••••••••'
export const NOTE_EMAILS_DATALIST_ID = 'account-note-emails'

export function emptyDraft(email = '', provider: NoteProvider = 'codex'): NoteDraft {
  return { chatgptPassword: '', email, provider, googlePassword: '', note: '' }
}

export function draftFromNote(note: AccountNote): NoteDraft {
  return {
    chatgptPassword: note.chatgptPassword ?? '',
    email: note.email,
    provider: note.provider,
    googlePassword: note.googlePassword ?? '',
    note: note.note ?? '',
  }
}

async function fetchNotes(accessToken: string): Promise<AccountNote[]> {
  const response = await fetch('/api/login/notes', {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  const payload = (await response.json().catch(() => null)) as
    | { error?: string; notes?: AccountNote[] }
    | null
  if (!response.ok) {
    throw new Error(payload?.error ?? 'Unable to load account notes.')
  }
  return payload?.notes ?? []
}

export interface AccountNotesController {
  adding: boolean
  busy: boolean
  byAccount: Map<string, AccountNote>
  cancel: () => void
  editing: NoteDraft | null
  error: string | null
  isEditing: (email: string | null | undefined, provider: NoteProvider) => boolean
  notes: AccountNote[]
  remove: (email: string, provider: NoteProvider) => Promise<void>
  revealed: Set<string>
  save: () => Promise<void>
  startAdd: (email?: string, provider?: NoteProvider) => void
  startEdit: (email: string, provider: NoteProvider) => void
  toggleReveal: (key: string) => void
  update: (patch: Partial<NoteDraft>) => void
}

export function useAccountNotes({
  onInvalidSession,
  session,
}: {
  onInvalidSession: (message?: string) => Promise<string>
  session: Session | null
}): AccountNotesController | null {
  const accessToken = session?.access_token ?? null
  const userId = session?.user.id ?? null
  const notesQuery = useQuery({
    enabled: Boolean(accessToken),
    queryFn: () => fetchNotes(accessToken as string),
    queryKey: ['account-notes', userId, 'provider'],
  })
  const [revealed, setRevealed] = useState<Set<string>>(new Set())
  const [editing, setEditing] = useState<NoteDraft | null>(null)
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!accessToken) return null

  const notes = notesQuery.data ?? []
  const byAccount = new Map(notes.map((note) => [noteKey(note.email, note.provider), note]))

  async function callApi(path: string, body: unknown) {
    const response = await fetch(path, {
      body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      method: 'POST',
    })
    const payload = (await response.json().catch(() => null)) as { error?: string } | null
    if (!response.ok) {
      const message = payload?.error ?? 'Request failed.'
      if (response.status === 401) {
        throw new Error(await onInvalidSession(message || INVALID_SESSION_MESSAGE))
      }
      throw new Error(message)
    }
  }

  return {
    adding,
    busy,
    byAccount,
    cancel: () => {
      setEditing(null)
      setAdding(false)
    },
    editing,
    error: notesQuery.error?.message ?? error,
    isEditing: (email, provider) => editing !== null && !adding && noteKey(editing.email, editing.provider) === noteKey(email, provider),
    notes,
    async remove(email, provider) {
      setBusy(true)
      setError(null)
      try {
        await callApi('/api/login/notes/delete', { email, provider })
        await queryClient.invalidateQueries({ queryKey: ['account-notes', userId, 'provider'] })
        if (editing && noteKey(editing.email, editing.provider) === noteKey(email, provider)) setEditing(null)
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : 'Unable to remove the note.')
      } finally {
        setBusy(false)
      }
    },
    revealed,
    async save() {
      if (!editing) return
      setBusy(true)
      setError(null)
      try {
        await callApi('/api/login/notes', { ...editing, email: normalizeNoteEmail(editing.email) })
        await queryClient.invalidateQueries({ queryKey: ['account-notes', userId, 'provider'] })
        // A note that says when the plan ends ("ends jan3") sets the plan's end date, which the order and chart read.
        const endDay = endDateFromNote(editing.note, Date.now())
        const account = endDay ? noteAccount(queryClient.getQueryData(['dashboard-accounts', userId]), editing.email, editing.provider) : null
        if (endDay && account && planEndToDateInput(account.plan_ends_at) !== endDay) {
          await callApi('/api/login/plan-end', { accountId: account.id, endsAt: planEndFromDateInput(endDay) })
          await queryClient.invalidateQueries({ queryKey: ['dashboard-accounts'] })
        }
        setEditing(null)
        setAdding(false)
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : 'Unable to save the note.')
      } finally {
        setBusy(false)
      }
    },
    startAdd: (email = '', provider = 'codex') => {
      setAdding(true)
      setEditing(emptyDraft(normalizeNoteEmail(email), provider))
    },
    startEdit: (email, provider) => {
      const existing = byAccount.get(noteKey(email, provider))
      setAdding(false)
      setEditing(existing ? draftFromNote(existing) : emptyDraft(normalizeNoteEmail(email), provider))
    },
    toggleReveal: (key) => {
      setRevealed((current) => {
        const next = new Set(current)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
    },
    update: (patch) => setEditing((current) => ({ ...(current ?? emptyDraft()), ...patch })),
  }
}

/** The owned dashboard row a note is about: same email, same provider. */
function noteAccount(rows: unknown, email: string, provider: 'codex' | 'claude') {
  const list = Array.isArray(rows) ? (rows as { id: string; email: string | null; account_key: string; access_scope?: string; plan_ends_at?: string | null }[]) : []
  const key = normalizeNoteEmail(email)
  return list.find((row) => row.access_scope === 'owned' && normalizeNoteEmail(row.email ?? '') === key &&
    isClaudeAccountKey(row.account_key) === (provider === 'claude')) ?? null
}
