/** The user's profile and the notes about them as the other machines of the group have them too. */
import type { SharedList } from '@goodvibes/contracts';
import { z } from 'zod';
import type { OwnerProfileStore } from './index.ts';

const FieldsSchema = z.object({
  displayName: z.string(),
  email: z.string(),
  phone: z.string(),
  timezone: z.string(),
  aliases: z.array(z.string()),
}).partial();
export type ProfileFields = z.infer<typeof FieldsSchema>;

export const SharedNoteSchema = z.object({
  section: z.enum(['preferences', 'relationships', 'routines', 'work', 'addresses', 'general']),
  text: z.string().min(1),
  disclosure: z.enum(['open', 'closed']),
  provenance: z.string().optional(),
  createdAt: z.number(),
});
export type SharedNote = z.infer<typeof SharedNoteSchema>;

export function sharedProfile(store: () => OwnerProfileStore, onPut: () => void): readonly SharedList[] {
  /** What the user has filled in, each by its name. */
  const fields = (): ReadonlyMap<string, unknown> => {
    const { displayName, email, phone, timezone, aliases = [] } = store().get() ?? {};
    return new Map<string, unknown>(Object.entries({ displayName, email, phone, timezone, aliases }).filter(([, value]) => value !== undefined && value.length > 0));
  };
  return [
    {
      name: 'profile',
      all: fields,
      get: (name) => fields().get(name),
      changedAt: () => store().get()?.updatedAt ?? 0,
      put: (name, value) => {
        store().fill(FieldsSchema.parse({ [name]: value }));
        return 'put';
      },
      remove: (name) => { store().fill({ [name]: name === 'aliases' ? [] : '' }); },
      onPut,
    },
    {
      name: 'profile-notes',
      all: () => store().sharedNotes(),
      get: (id) => store().sharedNotes(id).get(id),
      put: (id, value) => {
        store().keepNote(id, SharedNoteSchema.parse(value));
        return 'put';
      },
      remove: (id) => { store().deleteNote(id); },
      onPut,
    },
  ];
}
