import { useMutation, useQueryClient } from '@tanstack/react-query';
import { resource, useConnection, type SavedNote } from './api';
import { Icon, Problem } from './ui';
import './SavedNotes.css';

function Note({ note }: { note: SavedNote }) {
    const { api, online } = useConnection();
    const cache = useQueryClient();
    const undo = useMutation({
        mutationFn: () =>
            api.request(`${resource('memory', note.id)}/undo`, 'POST', { revision: note.revision }),
        onSettled: () => {
            for (const key of ['history', 'memory'])
                void cache.invalidateQueries({ queryKey: [key] });
        }
    });
    const gone = note.state === 'undone' || undo.isSuccess;
    return (
        <li className="savedNote" data-state={gone ? 'undone' : note.state}>
            <div className="flex">
                <Icon name="memory" />
                <span className="grow" dir="auto">
                    <b>
                        {gone ? 'Undone' : note.state === 'saved' ? 'Saved' : 'Saved, then edited'}
                    </b>
                    {gone ? ' Not kept in memory' : <> {note.text}</>}
                    {!gone && note.was && <small>Before: {note.was}</small>}
                </span>
                {!gone && note.state === 'saved' && (
                    <button
                        type="button"
                        className="chip"
                        disabled={!online || undo.isPending}
                        aria-label={`Undo: ${note.text}`}
                        onClick={() => undo.mutate()}
                    >
                        Undo
                    </button>
                )}
            </div>
            <Problem error={undo.error} />
        </li>
    );
}

/** What TARS added to its memory from this message, so a wrong one is one tap away from gone. */
export function SavedNotes({ notes }: { notes?: readonly SavedNote[] }) {
    if (!notes?.length) return null;
    return (
        <ul className="savedNotes" aria-label="Saved to memory">
            {notes.map((note) => (
                <Note key={`${note.id}:${note.revision}`} note={note} />
            ))}
        </ul>
    );
}
